import React from 'react';
import { Clock, Plus, Trash2 } from 'lucide-react';
import { MOMENT_KINDS } from '@remotion-src/lib/editingStyle';
import { newUid } from '../translate/subtitleRules';

const FIELD_LABELS = { title: 'Words', accent: 'Key word', detail: 'Small line', button: 'Button', value: 'Number' };
const INPUT = 'w-full min-w-0 bg-surface2 border border-edge rounded px-2 py-1 text-xs text-fg focus:outline-none focus:border-white/30';
const SMALL_BUTTON = 'px-1.5 py-0.5 rounded bg-surface2 border border-edge hover:bg-white/5';

/** The words a new or changed graphic starts with: what the old one said. */
const wordsFor = (kind, from = {}) => {
    const { fields, items } = MOMENT_KINDS[kind];
    const said = [from.title, from.accent, from.value, ...(from.items || [])].filter(Boolean);
    const patch = {};
    if (fields.includes('title')) patch.title = from.title || (items ? '' : said[0] || 'Your words'); // not an item twice
    if (fields.includes('value')) patch.value = from.value || '10X';
    if (fields.includes('button')) patch.button = from.button || 'Subscribe';
    if (items) patch.items = from.items?.length ? from.items.slice(0, items) : [said[0] || 'First', said[1] || 'Second'];
    return patch;
};

/**
 * Right-rail Graphics tab of a video made with an editing style: the list of
 * its graphics. Each can be reworded, turned into another kind, moved or deleted.
 */
function GraphicsPanel({ framing, dispatch, getCurrentSourceFrame, seekToSourceFrame, focusId }) {
    const { look } = framing;
    const srcFps = framing.source.fps;
    const moments = [...look.moments].sort((a, b) => a.startFrame - b.startFrame);
    const update = (id, patch) => dispatch({ type: 'UPDATE_MOMENT', id, patch, coalesce: `moment:${id}:${Object.keys(patch)}` });
    const focusRef = React.useRef(null);
    React.useEffect(() => { focusRef.current?.scrollIntoView({ block: 'nearest' }); }, [focusId]);

    const add = () => {
        const start = getCurrentSourceFrame();
        const end = Math.min(start + Math.round(2.5 * srcFps), framing.source.durationFrames);
        dispatch({ type: 'ADD_MOMENT', moment: { id: newUid(), kind: 'headline', startFrame: start, endFrame: end, tone: 'neutral', cues: [], title: 'Your words' } });
    };
    // Setting an edge past the other one moves the graphic there at its length.
    const setEdge = (m, edge) => {
        const at = getCurrentSourceFrame();
        const length = m.endFrame - m.startFrame;
        if (edge === 'start') update(m.id, { startFrame: at, endFrame: m.endFrame > at ? m.endFrame : at + length });
        else update(m.id, { startFrame: m.startFrame < at ? m.startFrame : Math.max(0, at - length), endFrame: Math.max(1, at) });
    };
    const fmt = (f) => `${(f / srcFps).toFixed(1)}s`;

    return (
        <div className="p-3">
            <label className="flex items-center gap-2 text-xs text-fg mb-3 cursor-pointer">
                <input type="checkbox" checked={!look.hidden} onChange={(e) => dispatch({ type: 'SET_LOOK', patch: { hidden: !e.target.checked } })} />
                Show the editing style
            </label>
            <div className="flex items-center justify-between mb-3">
                <p className="text-[11px] text-muted">{moments.length} graphics</p>
                <button type="button" onClick={add} className="flex items-center gap-1 px-2 py-1 rounded-md bg-surface2 border border-edge text-[11px] text-fg hover:bg-white/5">
                    <Plus size={12} /> Add at playhead
                </button>
            </div>
            <div className="space-y-2.5">
                {moments.map((m) => {
                    const { fields, items: maxItems } = MOMENT_KINDS[m.kind];
                    const items = m.items || [];
                    const setItem = (i, text) => update(m.id, { items: items.map((old, n) => (n === i ? text : old)) });
                    return (
                        <div
                            key={m.id}
                            ref={m.id === focusId ? focusRef : undefined}
                            className={`rounded-lg border bg-surface2/40 p-2.5 space-y-2 ${m.id === focusId ? 'border-viral/60' : 'border-edge'}`}
                        >
                            <div className="flex items-center gap-1.5">
                                <select
                                    value={m.kind}
                                    aria-label="Kind of graphic"
                                    onChange={(e) => dispatch({ type: 'UPDATE_MOMENT', id: m.id, patch: { kind: e.target.value, ...wordsFor(e.target.value, m) } })}
                                    className={`${INPUT} cursor-pointer`}
                                >
                                    {Object.entries(MOMENT_KINDS).map(([kind, { label }]) => <option key={kind} value={kind}>{label}</option>)}
                                </select>
                                <button type="button" onClick={() => dispatch({ type: 'REMOVE_MOMENT', id: m.id })} aria-label="Delete graphic" className="text-muted hover:text-red-400 p-1">
                                    <Trash2 size={13} />
                                </button>
                            </div>
                            {fields.map((name) => (
                                <label key={name} className="flex items-center gap-2 text-[10px] text-muted">
                                    <span className="w-14 shrink-0">{FIELD_LABELS[name]}</span>
                                    <input data-posthog-sensitive="true" value={m[name] || ''} maxLength={60} onChange={(e) => update(m.id, { [name]: e.target.value })} className={INPUT} />
                                </label>
                            ))}
                            {m.kind === 'headline' && look.style !== 'editorial-grid' && (
                                <label className="flex items-center gap-2 text-[10px] text-muted cursor-pointer">
                                    <input type="checkbox" checked={!!m.behind} onChange={(e) => update(m.id, { behind: e.target.checked })} />
                                    Words behind your head
                                </label>
                            )}
                            {maxItems > 0 && items.map((text, i) => (
                                <div key={i} className="flex items-center gap-2 text-[10px] text-muted">
                                    <span className="w-14 shrink-0">{i + 1}</span>
                                    <input data-posthog-sensitive="true" aria-label={`Item ${i + 1}`} value={text} maxLength={60} onChange={(e) => setItem(i, e.target.value)} className={INPUT} />
                                    {items.length > 1 && (
                                        <button type="button" aria-label={`Remove item ${i + 1}`} onClick={() => update(m.id, { items: items.filter((_, n) => n !== i), cues: (m.cues || []).filter((_, n) => n !== i) })} className="hover:text-red-400">
                                            <Trash2 size={11} />
                                        </button>
                                    )}
                                </div>
                            ))}
                            {maxItems > items.length && (
                                <button type="button" onClick={() => update(m.id, { items: [...items, 'New'] })} className="flex items-center gap-1 text-[10px] text-muted hover:text-fg">
                                    <Plus size={11} /> Add item
                                </button>
                            )}
                            <div className="flex items-center gap-2 text-[10px] text-muted">
                                <button type="button" onClick={() => seekToSourceFrame(m.startFrame)} title="Go to this graphic" className="flex items-center gap-1 hover:text-fg">
                                    <Clock size={11} /> {fmt(m.startFrame)} → {fmt(m.endFrame)}
                                </button>
                                <button type="button" onClick={() => setEdge(m, 'start')} className={`ml-auto ${SMALL_BUTTON}`}>Set start</button>
                                <button type="button" onClick={() => setEdge(m, 'end')} className={SMALL_BUTTON}>Set end</button>
                            </div>
                        </div>
                    );
                })}
            </div>
        </div>
    );
}

export default React.memo(GraphicsPanel);
