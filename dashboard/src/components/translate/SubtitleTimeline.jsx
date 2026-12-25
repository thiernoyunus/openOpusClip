import { useEffect, useRef, useState } from 'react';
import { RULES, fmtTime, plain } from './subtitleRules';
import { useClockTime } from './playClock';

const EDGE_PX = 7;

// CapCut-style subtitle track: each subtitle is a block you can drag to move,
// or drag by an edge to make it start/end earlier or later. Click empty space
// to move the playhead. Only blocks in view are drawn, so hour-long lectures
// stay smooth.
export default function SubtitleTimeline({
  cues, duration, clock, selected, zoom, range, playing,
  onSeek, onSelect, onChange, onCommit,
}) {
  const scrollRef = useRef(null);
  const dragRef = useRef(null);
  const [view, setView] = useState({ left: 0, width: 1000 });
  const width = Math.max(1, duration * zoom);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return undefined;
    const update = () => setView({ left: el.scrollLeft, width: el.clientWidth });
    update();
    el.addEventListener('scroll', update, { passive: true });
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => { el.removeEventListener('scroll', update); ro.disconnect(); };
  }, []);

  // Keep the selected block in view when picked.
  useEffect(() => {
    const el = scrollRef.current;
    const c = cues[selected];
    if (!el || !c || playing) return;
    const a = c.start * zoom;
    const b = c.end * zoom;
    if (a < el.scrollLeft || b > el.scrollLeft + el.clientWidth) el.scrollLeft = Math.max(0, a - el.clientWidth / 3);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected, zoom]);

  const timeAt = (clientX) => {
    const el = scrollRef.current;
    const rect = el.getBoundingClientRect();
    return Math.min(duration, Math.max(0, (clientX - rect.left + el.scrollLeft) / zoom));
  };

  const startDrag = (e, i) => {
    e.stopPropagation();
    const c = cues[i];
    const rect = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const mode = x < EDGE_PX ? 'start' : x > rect.width - EDGE_PX ? 'end' : 'move';
    dragRef.current = { i, mode, t0: timeAt(e.clientX), start: c.start, end: c.end, moved: false };
    onSelect(i);
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const onMove = (e) => {
    const d = dragRef.current;
    if (!d) return;
    const dt = timeAt(e.clientX) - d.t0;
    if (Math.abs(dt * zoom) > 2) d.moved = true;
    if (!d.moved) return;
    const prevEnd = d.i > 0 ? cues[d.i - 1].end + RULES.minGap : 0;
    const nextStart = d.i < cues.length - 1 ? cues[d.i + 1].start - RULES.minGap : duration;
    let { start, end } = d;
    if (d.mode === 'move') {
      const len = end - start;
      start = Math.min(Math.max(prevEnd, start + dt), nextStart - len);
      end = start + len;
    } else if (d.mode === 'start') {
      start = Math.min(Math.max(prevEnd, start + dt), end - 0.2);
    } else {
      end = Math.max(Math.min(nextStart, end + dt), start + 0.2);
    }
    // No room (neighbours too close): leave the subtitle as it is rather than
    // give it a negative length or push it into its neighbour.
    const eps = 1e-6;
    if (start < 0 || end - start < 0.2 - eps) return;
    if (start < Math.min(prevEnd, d.start) - eps || end > Math.max(nextStart, d.end) + eps) return;
    onChange(d.i, { start: +start.toFixed(3), end: +end.toFixed(3) });
  };

  const endDrag = () => {
    const d = dragRef.current;
    dragRef.current = null;
    if (d?.moved) onCommit();
    else if (d) onSeek(cues[d.i].start);
  };

  // Ruler ticks: about one label every 90 px.
  const steps = [0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600];
  const step = steps.find((s) => s * zoom >= 90) || 600;
  const t0 = Math.floor(view.left / zoom / step) * step;
  const t1 = (view.left + view.width) / zoom;
  const ticks = [];
  for (let t = t0; t <= t1 + step; t += step) ticks.push(t);

  const visLo = view.left / zoom - 10;
  const visHi = (view.left + view.width) / zoom + 10;

  return (
    <div
      ref={scrollRef}
      className="relative overflow-x-auto overflow-y-hidden custom-scrollbar bg-canvas border-t border-edge select-none"
      style={{ height: 112 }}
      onPointerDown={(e) => { if (e.target === e.currentTarget || e.target.dataset.track) onSeek(timeAt(e.clientX)); }}
    >
      <div className="relative h-full" style={{ width }} data-track="1">
        {/* ruler */}
        <div className="absolute inset-x-0 top-0 h-6 border-b border-edge" data-track="1">
          {ticks.map((t) => (
            <div key={t} className="absolute top-0 h-full border-l border-edge/70 pl-1 text-[10px] text-muted" style={{ left: t * zoom }} data-track="1">
              {fmtTime(t, false)}
            </div>
          ))}
        </div>
        {/* export range */}
        {range && (range.start != null || range.end != null) && (
          <div
            className="absolute top-6 bottom-0 bg-sky-400/10 border-x border-sky-400/60 pointer-events-none"
            style={{ left: (range.start ?? 0) * zoom, width: Math.max(1, ((range.end ?? duration) - (range.start ?? 0)) * zoom) }}
          />
        )}
        {/* subtitle blocks */}
        {cues.map((c, i) => {
          if (c.end < visLo || c.start > visHi) return null;
          const active = i === selected;
          const bad = plain(c.text).length / Math.max(0.001, c.end - c.start) > RULES.maxCps;
          return (
            <div
              key={c.uid}
              onPointerDown={(e) => startDrag(e, i)}
              onPointerMove={onMove}
              onPointerUp={endDrag}
              onPointerCancel={endDrag}
              title={plain(c.text)}
              className={`absolute top-9 h-16 rounded-md px-1.5 py-1 text-[11px] leading-tight overflow-hidden cursor-grab active:cursor-grabbing border ${
                active ? 'bg-sky-500/35 border-sky-300 text-white z-10' : bad ? 'bg-amber-500/20 border-amber-400/50 text-amber-100' : 'bg-white/10 border-white/15 text-zinc-200 hover:bg-white/15'
              }`}
              style={{ left: c.start * zoom, width: Math.max(4, (c.end - c.start) * zoom) }}
            >
              <span className="absolute inset-y-0 left-0 w-1.5 cursor-ew-resize" />
              <span className="absolute inset-y-0 right-0 w-1.5 cursor-ew-resize" />
              <span className="line-clamp-3 break-words">{plain(c.text)}</span>
            </div>
          );
        })}
        {/* playhead */}
        <Playhead clock={clock} zoom={zoom} playing={playing} scrollRef={scrollRef} />
      </div>
    </div>
  );
}

// Follows the video on its own, so the blocks don't re-render on every frame.
function Playhead({ clock, zoom, playing, scrollRef }) {
  const x = useClockTime(clock) * zoom;
  // Keep the playhead in view while playing.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !playing) return;
    if (x < el.scrollLeft || x > el.scrollLeft + el.clientWidth - 40) el.scrollLeft = Math.max(0, x - 80);
  }, [x, playing, scrollRef]);
  return (
    <div className="absolute top-0 bottom-0 w-px bg-red-500 pointer-events-none z-20" style={{ left: x }}>
      <div className="w-2.5 h-2.5 -ml-[5px] bg-red-500 rounded-sm" />
    </div>
  );
}
