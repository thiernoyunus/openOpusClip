import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Loader2, AlertCircle, Plus, Minus, X } from 'lucide-react';
import { getApiUrl } from '../../config';
import { fmtTime } from '../translate/subtitleRules';
import useEscape from './useEscape';

/** m:ss.t — the steppers move by half a second. */
const fmtTenths = (sec) => {
    const tenths = Math.round(sec * 10);
    return `${fmtTime(tenths / 10, false)}.${tenths % 10}`;
};

const MAX_LEN = 120;

function Stepper({ label, value, edge, onStep }) {
    return (
        <div className="flex items-center gap-2">
            <span className="text-[11px] text-muted w-10">{label}</span>
            <button
                type="button"
                onClick={() => onStep(edge, -0.5)}
                className="size-6 rounded-md border border-edge bg-surface2 text-zinc-300 hover:text-fg hover:bg-white/10 flex items-center justify-center"
            >
                <Minus size={12} />
            </button>
            <span className="text-sm text-fg tabular-nums w-16 text-center">{fmtTenths(value)}</span>
            <button
                type="button"
                onClick={() => onStep(edge, 0.5)}
                className="size-6 rounded-md border border-edge bg-surface2 text-zinc-300 hover:text-fg hover:bg-white/10 flex items-center justify-center"
            >
                <Plus size={12} />
            </button>
        </div>
    );
}

/**
 * "Extend a clip" picker (Opus-style). Pulls an arbitrary contiguous section of
 * the FULL original video into the current short. Left: the full-source
 * transcript grouped by segment — click a segment to start a selection, click
 * another to extend it (contiguous range). Right: a preview of the original
 * seeking to the selection start, with ±0.5s steppers and an Add button.
 */
export default function ExtendClipModal({ jobId, initialSec, usedRanges = [], onClose, onAdd }) {
    const [data, setData] = useState(null); // { hasOriginal, duration, segments }
    const [loadError, setLoadError] = useState(null);
    const [range, setRange] = useState(null); // { anchor, focus } segment indices
    const [bounds, setBounds] = useState(null); // { start, end } fine-tuned seconds
    const videoRef = useRef(null);
    const listRef = useRef(null);
    const openedRef = useRef(false);
    const dialogRef = useRef(null);
    const draggingRef = useRef(false); // mousedown on a segment -> drag extends the selection

    useEscape(onClose);
    // Take focus from the button that opened this, so keys reach the dialog and
    // not the editor's shortcuts behind it.
    useEffect(() => dialogRef.current.focus(), []);

    const originalUrl = getApiUrl(`/videos/${jobId}/original.mp4`);

    useEffect(() => {
        let cancelled = false;
        fetch(getApiUrl(`/api/source-transcript/${jobId}`))
            .then((res) => {
                if (!res.ok) throw new Error(`Could not load the source transcript (${res.status}).`);
                return res.json();
            })
            .then((d) => { if (!cancelled) setData(d); })
            .catch((e) => { if (!cancelled) setLoadError(e.message); });
        return () => { cancelled = true; };
    }, [jobId]);

    // A trimmed "Don't clip" project starts with only the part around the clip
    // written down. Opening this window writes down the rest, then swaps the
    // full list in without moving what is on screen or selected.
    const [filling, setFilling] = useState('starting'); // 'starting' | 'running' | 'failed'
    const isPartial = !!data?.partial && data.hasOriginal;
    const viewRef = useRef(null); // { start, end } selection as shown now
    const keepRef = useRef(null); // { time, top } of the topmost sentence in view before the swap
    const swappedRef = useRef(false);

    const completeTranscript = useCallback(async () => {
        setFilling('starting');
        try {
            const res = await fetch(getApiUrl(`/api/source-transcript/${jobId}/complete`), { method: 'POST' });
            setFilling(res.ok ? 'running' : 'failed');
        } catch {
            setFilling('failed');
        }
    }, [jobId]);

    useEffect(() => {
        if (isPartial) completeTranscript();
    }, [isPartial, completeTranscript]);

    useEffect(() => {
        if (!isPartial || filling !== 'running') return;
        let stopped = false;
        const timer = setInterval(async () => {
            let d;
            try {
                const res = await fetch(getApiUrl(`/api/source-transcript/${jobId}`));
                if (!res.ok) return;
                d = await res.json();
            } catch { return; } // offline for a moment: ask again
            if (stopped || (d.partial && d.completing === 'running')) return;
            if (d.partial) {
                setFilling('failed');
                return;
            }
            const list = listRef.current;
            const top = list.getBoundingClientRect().top;
            const row = [...list.children].find((el) => el.dataset.segIndex && el.getBoundingClientRect().bottom > top);
            if (row) keepRef.current = { time: Number(row.dataset.start), top: row.getBoundingClientRect().top };
            const sel = viewRef.current;
            if (sel && d.segments.length) {
                const at = (t) => {
                    const i = d.segments.findIndex((s) => s.end > t);
                    return i === -1 ? d.segments.length - 1 : i;
                };
                swappedRef.current = true;
                setRange({ anchor: at(sel.start), focus: at(sel.end - 0.05) });
                setBounds(sel);
            }
            setData(d);
        }, 3000);
        return () => { stopped = true; clearInterval(timer); };
    }, [isPartial, filling, jobId]);

    useLayoutEffect(() => {
        const keep = keepRef.current;
        if (!keep) return;
        keepRef.current = null;
        const row = [...listRef.current.children].find((el) => Number(el.dataset.start) >= keep.time);
        if (row) listRef.current.scrollTop += row.getBoundingClientRect().top - keep.top;
    }, [data]);

    const segments = data?.segments || [];

    // Whether each source segment is already on the short's timeline (white)
    // or not yet used (gray) — Opus-style visual orientation.
    const usedBySeg = useMemo(
        () => segments.map((seg) => {
            const mid = (seg.start + seg.end) / 2;
            return usedRanges.some((r) => mid >= r.start && mid < r.end);
        }),
        [segments, usedRanges]
    );

    const selRange = useMemo(
        () => (range ? { lo: Math.min(range.anchor, range.focus), hi: Math.max(range.anchor, range.focus) } : null),
        [range]
    );

    // Selection seconds: fine-tuned bounds override the segment edges.
    const start = bounds ? bounds.start : selRange ? segments[selRange.lo]?.start ?? 0 : 0;
    const end = bounds ? bounds.end : selRange ? segments[selRange.hi]?.end ?? 0 : 0;
    const len = Math.max(0, end - start);
    const tooLong = len > MAX_LEN;
    useEffect(() => { viewRef.current = selRange ? { start, end } : null; }, [selRange, start, end]);

    // Seek the preview to the selection start whenever it changes.
    useEffect(() => {
        if (swappedRef.current) { // same selection in the full list: keep playing
            swappedRef.current = false;
            return;
        }
        if (selRange && videoRef.current) {
            try { videoRef.current.currentTime = start; } catch { /* not ready yet */ }
        }
    }, [start, selRange]);

    // On open, jump to the spot the "+" was clicked (initialSec is in
    // original-video seconds) and PRESELECT the nearest segment that isn't on
    // the timeline yet — Opus behavior: the picker opens where you're
    // extending with the addable part already highlighted, ready to Add.
    useEffect(() => {
        if (!data || initialSec == null || segments.length === 0 || openedRef.current) return;
        openedRef.current = true;
        let best = -1;
        let bestDist = Infinity;
        segments.forEach((s, i) => {
            const d = Math.abs((s.start + s.end) / 2 - initialSec);
            if (!usedBySeg[i] && d < bestDist && d <= 15) {
                best = i;
                bestDist = d;
            }
        });
        if (best === -1) {
            // Everything nearby is already used — highlight the segment at the
            // anchor point so the user still sees where they are.
            const idx = segments.findIndex((s) => s.end >= initialSec);
            best = idx === -1 ? segments.length - 1 : idx;
        }
        setRange({ anchor: best, focus: best });
        listRef.current
            ?.querySelector(`[data-seg-index="${best}"]`)
            ?.scrollIntoView({ block: 'center' });
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [data]); // once, when the transcript first loads

    // End a drag-selection wherever the mouse is released.
    useEffect(() => {
        const up = () => { draggingRef.current = false; };
        window.addEventListener('mouseup', up);
        return () => window.removeEventListener('mouseup', up);
    }, []);

    const onSegmentDown = (i, e) => {
        setBounds(null);
        if (e.shiftKey && range) {
            setRange({ anchor: range.anchor, focus: i });
        } else {
            setRange({ anchor: i, focus: i });
            // Only a real mousedown starts a drag — a keyboard select (Enter/
            // Space) has no matching mouseup to clear the flag, which would
            // otherwise leave the next mouse-hover free-extending the range.
            if (e.type === 'mousedown') draggingRef.current = true;
        }
    };

    const onSegmentEnter = (i) => {
        if (!draggingRef.current) return;
        setBounds(null);
        setRange((r) => (r ? { anchor: r.anchor, focus: i } : { anchor: i, focus: i }));
    };

    const step = (edge, delta) => {
        // Stay inside what is written down, so the added part has its captions.
        const first = data?.partial?.start ?? 0;
        const dur = data?.partial?.end ?? (data?.duration || Infinity);
        setBounds((prev) => {
            const b = prev || { start, end };
            if (edge === 'start') return { start: Math.max(first, Math.min(b.start + delta, b.end - 0.5)), end: b.end };
            return { start: b.start, end: Math.max(b.start + 0.5, Math.min(b.end + delta, dur)) };
        });
    };

    const canAdd = data?.hasOriginal && selRange && len >= 0.5 && !tooLong;

    return (
        <div
            className="fixed inset-0 z-[100] bg-black/70 flex items-center justify-center px-4"
            onMouseDown={onClose}
            onKeyDown={(e) => e.stopPropagation()}
        >
            <div
                ref={dialogRef}
                tabIndex={-1}
                className="outline-none w-[900px] max-w-[calc(100vw-32px)] h-[600px] max-h-[calc(100vh-64px)] rounded-xl border border-edge bg-surface shadow-2xl flex flex-col overflow-hidden"
                onMouseDown={(e) => e.stopPropagation()}
            >
                <div className="flex items-center justify-between h-12 px-4 border-b border-edge shrink-0">
                    <div>
                        <h2 className="text-sm font-medium text-fg">Extend a clip</h2>
                        <p className="text-[11px] text-muted">Pull a section of the original video into this short.</p>
                    </div>
                    <button
                        onClick={onClose}
                        className="size-8 rounded-md text-muted hover:text-fg hover:bg-white/5 flex items-center justify-center"
                        aria-label="Close"
                    >
                        <X size={16} />
                    </button>
                </div>

                {loadError ? (
                    <div className="flex-1 flex flex-col items-center justify-center gap-2 text-muted p-8 text-center">
                        <AlertCircle size={24} className="text-red-400" />
                        <p className="text-sm max-w-sm">{loadError}</p>
                    </div>
                ) : !data ? (
                    <div className="flex-1 flex flex-col items-center justify-center gap-2 text-muted">
                        <Loader2 size={24} className="animate-spin" />
                        <p className="text-sm">Loading original transcript…</p>
                    </div>
                ) : !data.hasOriginal ? (
                    <div className="flex-1 flex flex-col items-center justify-center gap-2 text-muted p-8 text-center">
                        <AlertCircle size={24} className="text-amber-400" />
                        <p className="text-sm max-w-sm">
                            Original video not available for this project — process the video again to enable Extend.
                        </p>
                    </div>
                ) : (
                    <div className="flex-1 flex min-h-0">
                        {/* Left: source transcript, grouped by segment */}
                        <div className="w-1/2 border-r border-edge flex flex-col min-h-0">
                            <div className="px-4 py-2 text-[11px] text-muted border-b border-edge shrink-0">
                                Click or drag to select a section · Shift-click to extend it
                            </div>
                            {isPartial && (
                                <div className="px-4 py-2 text-[11px] text-muted border-b border-edge shrink-0 flex items-center gap-2">
                                    {filling === 'failed' ? (
                                        <>
                                            <span>Could not write down the rest of the video.</span>
                                            <button type="button" onClick={completeTranscript} className="shrink-0 underline text-zinc-300 hover:text-fg">
                                                Try again
                                            </button>
                                        </>
                                    ) : (
                                        <>
                                            <Loader2 size={12} className="animate-spin shrink-0" />
                                            Writing down the rest of the video. You can already use this part.
                                        </>
                                    )}
                                </div>
                            )}
                            <div ref={listRef} className="flex-1 overflow-y-auto custom-scrollbar p-3 space-y-1 select-none">
                                {segments.map((seg, i) => {
                                    const inSel = selRange && i >= selRange.lo && i <= selRange.hi;
                                    const used = usedBySeg[i];
                                    return (
                                        <button
                                            key={i}
                                            type="button"
                                            data-seg-index={i}
                                            data-start={seg.start}
                                            title={used ? 'Already in this short' : undefined}
                                            onMouseDown={(e) => onSegmentDown(i, e)}
                                            onMouseEnter={() => onSegmentEnter(i)}
                                            onKeyDown={(e) => {
                                                // Keyboard equivalent of mousedown-select (drag-select has no
                                                // keyboard analog, but Enter/Space + Shift covers select/extend).
                                                if (e.key === 'Enter' || e.key === ' ') {
                                                    e.preventDefault();
                                                    onSegmentDown(i, e);
                                                }
                                            }}
                                            className={`w-full text-left rounded-md px-2.5 py-1.5 transition-colors ${
                                                inSel ? 'bg-lime-300/20 border border-lime-300/40' : 'hover:bg-white/5 border border-transparent'
                                            }`}
                                        >
                                            <span className="text-[10px] tabular-nums text-zinc-600 mr-2">[{fmtTime(seg.start, false)}]</span>
                                            {/* Opus-style orientation: white = already in the short, gray = not yet used; selecting brightens it */}
                                            <span className={`ph-mask text-xs ${inSel || used ? 'text-zinc-100' : 'text-zinc-500'}`}>
                                                {seg.words.map((w) => w.text).join(' ')}
                                            </span>
                                        </button>
                                    );
                                })}
                                {segments.length === 0 && (
                                    <p className="text-xs text-muted p-2">No transcript available.</p>
                                )}
                            </div>
                        </div>

                        {/* Right: preview + selection readout */}
                        <div className="w-1/2 flex flex-col min-h-0">
                            <div className="flex-1 min-h-0 bg-black flex items-center justify-center p-3">
                                <video
                                    ref={videoRef}
                                    src={originalUrl}
                                    controls
                                    onLoadedMetadata={(e) => {
                                        // Cue the current spot once the file is seekable
                                        // (the seek effects may have fired too early).
                                        if (selRange) e.currentTarget.currentTime = start;
                                        else if (initialSec != null) e.currentTarget.currentTime = initialSec;
                                    }}
                                    className="max-w-full max-h-full rounded-md"
                                />
                            </div>
                            <div className="shrink-0 border-t border-edge p-4 space-y-3">
                                {selRange ? (
                                    <>
                                        <Stepper label="Start" value={start} edge="start" onStep={step} />
                                        <Stepper label="End" value={end} edge="end" onStep={step} />
                                        <div className={`text-[11px] ${tooLong ? 'text-red-400' : 'text-muted'}`}>
                                            {tooLong
                                                ? `Selection is ${Math.round(len)}s — max ${MAX_LEN}s.`
                                                : `Selected ${len.toFixed(1)}s`}
                                        </div>
                                    </>
                                ) : (
                                    <p className="text-[11px] text-muted">Select one or more segments to choose a section.</p>
                                )}
                                <div className="flex items-center gap-2">
                                    <button
                                        type="button"
                                        disabled={!canAdd}
                                        onClick={() => onAdd(start, end)}
                                        className="flex items-center gap-1.5 px-4 py-2 rounded-lg bg-viral/15 border border-viral/40 text-sm text-viral hover:bg-viral/25 transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
                                    >
                                        <Plus size={14} /> Add to clip
                                    </button>
                                    <button
                                        type="button"
                                        onClick={onClose}
                                        className="text-[12px] text-muted hover:text-fg px-3 py-2"
                                    >
                                        Cancel
                                    </button>
                                </div>
                            </div>
                        </div>
                    </div>
                )}
            </div>
        </div>
    );
}
