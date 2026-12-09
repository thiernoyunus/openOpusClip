import React, { useState } from 'react';
import { Type, Bookmark, Check, Sparkles, Pencil, ArrowLeft, Wand2, Eraser, Loader2 } from 'lucide-react';
import { defaultSubtitleConfig, saveDefaultCaptionStyle } from './useEditorState';
import { CAPTION_TEMPLATES, resolveTemplateId, getCaptionTemplate } from '@remotion-src/lib/captionTemplates';
import { SUBTITLE_FONTS } from '@remotion-src/lib/fonts';
import { getApiUrl } from '../../config';
import { aiHeaders, hasAiKey } from '../../lib/aiSettings';
import CaptionPreview from './CaptionPreview';
import { DEFAULT_EMOJI_SIZE } from '@remotion-src/compositions/Subtitles';
import { sourceToOutputAll } from '@remotion-src/lib/edl';
import { EDITOR_FPS } from './EditorCanvas';
import { normalizeEmoji } from './emojiCatalog';

const POSITIONS = ['top', 'middle', 'bottom'];
const HIGHLIGHTS = ['#FFDD00', '#3dd68c', '#FF5C5C', '#5CA8FF', '#00E5FF', '#FFD700', '#FFFFFF'];
const TEXT_PRESETS = ['#FFFFFF', '#000000', '#FFDD00', '#FF4444', '#00FF88', '#00BBFF', '#FF69B4'];
const FONT_OPTIONS = Object.keys(SUBTITLE_FONTS);
const WEIGHTS = [
    { v: '', l: 'Default' },
    { v: 300, l: 'Light' },
    { v: 400, l: 'Regular' },
    { v: 500, l: 'Medium' },
    { v: 600, l: 'Semibold' },
    { v: 700, l: 'Bold' },
    { v: 800, l: 'Extrabold' },
    { v: 900, l: 'Black' },
];
const SHADOW_OPTIONS = [
    { value: 'none', label: 'None' },
    { value: 'small', label: 'Small' },
    { value: 'medium', label: 'Medium' },
    { value: 'large', label: 'Large' },
];
const CAPTION_ANIM_OPTIONS = [
    { v: 'none', l: 'None' },
    { v: 'show-in', l: 'Show in' },
    { v: 'pop-in', l: 'Pop in' },
    { v: 'pop-out', l: 'Pop out' },
    { v: 'bounce-in', l: 'Bounce in' },
    { v: 'zoom-out', l: 'Zoom out' },
    { v: 'zoom-in', l: 'Zoom in' },
    { v: 'rotate-wiggle', l: 'Rotate wiggle' },
    { v: 'rotate-wiggle-small', l: 'Rotate wiggle small' },
    { v: 'rotate-wiggle-mini', l: 'Rotate wiggle mini' },
    { v: 'rotate-wiggle-scale', l: 'Rotate wiggle scale' },
    { v: 'pop-in-zoom', l: 'Pop in zoom' },
    { v: 'fade', l: 'Fade (in & out)' },
    { v: 'fade-in', l: 'Fade in' },
    { v: 'fade-out', l: 'Fade out' },
    { v: 'scale-bounce', l: 'Scale bounce' },
    { v: 'rotate-left', l: 'Rotate left' },
    { v: 'rotate-right', l: 'Rotate right' },
    { v: 'rotate-slow-right', l: 'Rotate slow right' },
    { v: 'rotate-slow-left', l: 'Rotate slow left' },
    { v: 'scale-slow-in', l: 'Scale slow in' },
    { v: 'slide-up', l: 'Slide up' },
    { v: 'slide-up-zoom-out', l: 'Slide up zoom out' },
    { v: 'slide-up-out', l: 'Slide up out' },
    { v: 'scale-rotate-right', l: 'Scale rotate right' },
    { v: 'typewriter', l: 'Typewriter' },
    { v: 'typewriter-simple', l: 'Typewriter simple' },
    { v: 'letter-fade-in', l: 'Letter fade in' },
    { v: 'screw-in', l: 'Screw in' },
    { v: 'letter-spacing-in', l: 'Letter spacing in' },
    { v: 'letter-spacing-bounce-in', l: 'Letter spacing bounce in' },
    { v: 'letter-spacing-large-in', l: 'Letter spacing large in' },
    { v: 'slide-right-bounce', l: 'Slide right bounce' },
    { v: 'slide-right-dust', l: 'Slide right dust' },
    { v: 'slide-up-wiggle', l: 'Slide up wiggle' },
    { v: 'slide-up-in', l: 'Slide up in' },
    { v: 'slide-left-in-typewriter', l: 'Slide left in typewriter' },
    { v: 'blink-fade', l: 'Blink fade' },
    { v: 'border-reveal', l: 'Border reveal' },
];
const WORD_ANIM_OPTIONS = [
    { v: 'none', l: 'None' },
    { v: 'fade-in', l: 'Fade in' },
    { v: 'show-in', l: 'Show in' },
    { v: 'show-in-fast', l: 'Show in fast' },
    { v: 'zoom-in', l: 'Zoom in' },
    { v: 'opacity-30', l: 'Opacity 30' },
    { v: 'slide-up', l: 'Slide up' },
    { v: 'slide-up-fast', l: 'Slide up fast' },
    { v: 'fade-in-fast', l: 'Fade in fast' },
    { v: 'white-flash-reveal', l: 'White flash reveal' },
    { v: 'slide-right-dust', l: 'Slide right dust' },
];
const EMOJI_PLACEMENTS = [
    { value: 'above-word', label: 'Above' },
    { value: 'below-word', label: 'Below' },
    { value: 'inline', label: 'Inline' },
    { value: 'none', label: 'Off' },
];
const EMOJI_ANIM_OPTIONS = [
    { v: 'none', l: 'None' },
    { v: 'scale', l: 'Scale' },
    { v: 'slide-up', l: 'Slide up' },
    { v: 'slide-up-down', l: 'Slide up down' },
    { v: 'slide-down', l: 'Slide down' },
    { v: 'slide-right', l: 'Slide right' },
    { v: 'slide-left', l: 'Slide left' },
    { v: 'slide-bottom-right', l: 'Slide bottom right' },
    { v: 'slide-top-right', l: 'Slide top right' },
    { v: 'pop-in', l: 'Pop in' },
    { v: 'bounce-in', l: 'Bounce in' },
    { v: 'rotate', l: 'Rotate' },
    { v: 'fade-in', l: 'Fade in' },
    { v: 'slide-diagonal-bottom-left', l: 'Slide diagonal bottom left' },
    { v: 'slide-diagonal-bottom-right', l: 'Slide diagonal bottom right' },
    { v: 'slide-diagonal-top-left', l: 'Slide diagonal top left' },
    { v: 'slide-diagonal-top-right', l: 'Slide diagonal top right' },
    { v: 'bounce-in-wiggle', l: 'Bounce in wiggle' },
    { v: 'float', l: 'Float' },
];

const EFFECT_TEMPLATES = CAPTION_TEMPLATES.filter((t) => t.category === 'effects');
const CLASSIC_TEMPLATES = CAPTION_TEMPLATES.filter((t) => t.category === 'classic');

/** `<input type="color">` needs a #rrggbb value; fall back when missing/named. */
const toHex = (c) => (typeof c === 'string' && /^#[0-9a-fA-F]{6}$/.test(c) ? c : '#000000');
const eqColor = (a, b) => (a || '').toLowerCase() === (b || '').toLowerCase();

/** Preview chip for a template, rendered with its own font/colors. */
function TemplateButton({ tpl, active, onClick, onCustomize }) {
    return (
        <button
            onClick={onClick}
            className={`relative px-2 py-2 rounded-lg border transition-colors ${
                active ? 'bg-viral/15 border-viral/50' : 'border-edge bg-surface2/50 hover:bg-white/5'
            }`}
        >
            {active && onCustomize && (
                <span
                    role="button"
                    tabIndex={0}
                    onClick={(e) => { e.stopPropagation(); onCustomize(); }}
                    onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.stopPropagation(); onCustomize(); } }}
                    title="Customize this style"
                    // z-10: the animated preview below is drawn later and its
                    // transformed words paint (and catch clicks) over this
                    // corner, so a click often landed on a word instead.
                    className="absolute z-10 top-1 right-1 w-5 h-5 rounded-md bg-black/60 text-white flex items-center justify-center hover:bg-black/80 transition-colors"
                >
                    <Pencil size={11} />
                </span>
            )}
            <span className="flex items-center justify-center w-full h-11 overflow-hidden pointer-events-none">
                <CaptionPreview templateId={tpl.id} animate={active} />
            </span>
            <span className="block text-[10px] text-muted mt-1 truncate">{tpl.label}</span>
        </button>
    );
}

/** Swatch presets + a custom color picker, all writing one color field. */
function ColorField({ label, value, presets, onChange }) {
    return (
        <div>
            <span className="block text-[11px] text-muted mb-1.5">{label}</span>
            <div className="flex flex-wrap items-center gap-1.5">
                {presets.map((c) => (
                    <button
                        key={c}
                        onClick={() => onChange(c)}
                        style={{ backgroundColor: c }}
                        className={`w-7 h-7 rounded-full border-2 transition-transform hover:scale-110 ${
                            eqColor(value, c) ? 'border-white' : 'border-transparent'
                        }`}
                        aria-label={`${label} ${c}`}
                    />
                ))}
                <label
                    className="relative w-7 h-7 rounded-full border-2 border-dashed border-edge cursor-pointer flex items-center justify-center hover:border-white/50 overflow-hidden"
                    title="Custom color"
                >
                    <span className="text-[12px] text-muted leading-none">+</span>
                    <input
                        type="color"
                        value={toHex(value)}
                        onChange={(e) => onChange(e.target.value)}
                        className="absolute inset-0 opacity-0 cursor-pointer"
                    />
                </label>
            </div>
        </div>
    );
}

/** Yes/No (or custom-labelled) two-state toggle. */
function Toggle({ value, onChange, yes = 'Yes', no = 'No' }) {
    return (
        <div className="grid grid-cols-2 gap-1.5">
            {[[true, yes], [false, no]].map(([v, l]) => (
                <button
                    key={l}
                    onClick={() => onChange(v)}
                    className={`px-2 py-1.5 rounded-lg border text-[11px] transition-colors ${
                        value === v
                            ? 'bg-viral/15 border-viral/50 text-fg'
                            : 'bg-surface2/50 border-edge text-muted hover:bg-white/5'
                    }`}
                >
                    {l}
                </button>
            ))}
        </div>
    );
}

/** Equal-width segmented buttons. */
function Seg({ options, value, onChange }) {
    return (
        <div className="grid gap-1.5" style={{ gridTemplateColumns: `repeat(${options.length}, minmax(0, 1fr))` }}>
            {options.map((o) => (
                <button
                    key={o.value}
                    onClick={() => onChange(o.value)}
                    className={`px-2 py-1.5 rounded-lg border text-[11px] capitalize transition-colors ${
                        value === o.value
                            ? 'bg-viral/15 border-viral/50 text-fg'
                            : 'bg-surface2/50 border-edge text-muted hover:bg-white/5'
                    }`}
                >
                    {o.label}
                </button>
            ))}
        </div>
    );
}

/** Labeled range slider with a live value readout. */
function RangeRow({ label, value, min, max, step = 1, fmt, onChange }) {
    return (
        <div>
            <span className="block text-[11px] text-muted mb-1.5">
                {label} <span className="text-zinc-500 tabular-nums">({fmt ? fmt(value) : value})</span>
            </span>
            <input
                type="range"
                min={min}
                max={max}
                step={step}
                value={value}
                onChange={(e) => onChange(Number(e.target.value))}
                className="w-full accent-white"
            />
        </div>
    );
}

/**
 * Right-rail Captions tab. Grid mode lets you enable/disable captions and pick a
 * template (classic animations or animated effect styles). The pencil on the active
 * style — or the "Customize" button — opens an inline customize sub-panel exposing
 * the full SubtitleStyle (font/weight/case/size/colors/stroke/shadow/background),
 * Submagic-style. All edits flow through SET_SUBTITLES so the live preview updates
 * instantly and they persist with Save / are baked into the Export.
 */
function CaptionsPanel({ framing, captions, dispatch, captionScope = 'all', setCaptionScope, getCurrentClipId }) {
    const subs = framing.subtitles || null;
    const customPlaced = subs && typeof subs.x === 'number' && typeof subs.y === 'number';
    const [savedDefault, setSavedDefault] = useState(false);
    const [customizing, setCustomizing] = useState(false);
    const [enhancing, setEnhancing] = useState(false);
    const [enhanceError, setEnhanceError] = useState(null);

    const setStyle = (patch) =>
        dispatch({
            type: 'SET_SUBTITLES',
            subtitles: { ...subs, style: { ...subs.style, ...patch } },
        });

    // Choosing a preset clears any free-drag x/y. Scope decides whether it edits
    // the GLOBAL subtitle position (all clips) or only the clip at the playhead.
    const setPosition = (pos) => {
        if (captionScope === 'clip') {
            const clipId = getCurrentClipId?.();
            if (clipId) {
                const clip = framing.clips.find((c) => c.id === clipId);
                // Merge so a preset keeps maxWidthPct (smart placement); drop x/y
                // so the preset wins over any prior free-drag on this clip.
                const placement = { ...clip?.captionPlacement, position: pos };
                delete placement.x;
                delete placement.y;
                dispatch({ type: 'SET_CLIP_CAPTION_PLACEMENT', clipId, placement });
            }
            return;
        }
        // All clips: set the global position AND clear per-clip overrides, so the
        // preset applies everywhere (overrides otherwise win at render and the
        // change wouldn't show on overridden clips).
        dispatch({ type: 'APPLY_CAPTION_PLACEMENT_TO_ALL', placement: { position: pos } });
    };

    // Clear the current clip's override (back to the global position).
    const resetCurrentClip = () => {
        const clipId = getCurrentClipId?.();
        if (clipId) dispatch({ type: 'SET_CLIP_CAPTION_PLACEMENT', clipId, placement: null });
    };

    // Promote the current placement to the GLOBAL position + clear all overrides.
    const applyCurrentToAll = () => {
        const clipId = getCurrentClipId?.();
        const clip = clipId ? framing.clips.find((c) => c.id === clipId) : null;
        const placement = clip?.captionPlacement
            ?? (customPlaced ? { x: subs.x, y: subs.y } : { position: subs?.position });
        dispatch({ type: 'APPLY_CAPTION_PLACEMENT_TO_ALL', placement });
    };

    // Resolve which position preset shows as active. In clip scope, reflect the
    // clip-at-the-playhead's override (x/y → none lit; else its position, falling
    // back to the global effective position when the clip has no override).
    const scopedClip = captionScope === 'clip'
        ? (() => { const id = getCurrentClipId?.(); return id ? framing.clips.find((c) => c.id === id) : null; })()
        : null;
    const scopedPlacement = scopedClip?.captionPlacement;
    const scopedCustomPlaced = scopedPlacement && typeof scopedPlacement.x === 'number' && typeof scopedPlacement.y === 'number';
    const activePosition = captionScope === 'clip'
        ? (scopedCustomPlaced ? null : (scopedPlacement?.position ?? (customPlaced ? null : subs?.position)))
        : (customPlaced ? null : subs?.position);

    // Shared placement UI (scope toggle + position presets + per-clip actions),
    // rendered in both the quick view and the customize view.
    const placementSection = (
        <div>
            <span className="block text-[11px] text-muted mb-1.5">Caption placement</span>
            <Seg
                options={[{ value: 'all', label: 'All clips' }, { value: 'clip', label: 'This clip' }]}
                value={captionScope}
                onChange={(v) => setCaptionScope?.(v)}
            />
            <div className="mt-2">
                <Seg
                    options={POSITIONS.map((p) => ({ value: p, label: p }))}
                    value={activePosition}
                    onChange={setPosition}
                />
            </div>
            <p className="text-[10px] text-zinc-500 mt-1.5">
                {captionScope === 'clip'
                    ? 'Editing the clip at the playhead — drag the caption or pick a position. Other clips keep the global position.'
                    : customPlaced
                    ? 'Custom position set — pick a preset to reset.'
                    : 'Drag the caption on the canvas, or pick a position for every clip.'}
            </p>
            {captionScope === 'clip' && (
                <div className="mt-2 flex gap-2">
                    <button
                        type="button"
                        onClick={resetCurrentClip}
                        className="text-[11px] px-2 py-1 rounded border border-edge text-muted hover:text-fg hover:bg-white/5 transition-colors"
                    >
                        Reset this clip
                    </button>
                    <button
                        type="button"
                        onClick={applyCurrentToAll}
                        className="text-[11px] px-2 py-1 rounded border border-edge text-muted hover:text-fg hover:bg-white/5 transition-colors"
                    >
                        Apply to all clips
                    </button>
                </div>
            )}
        </div>
    );

    const applyTemplate = (tpl) =>
        dispatch({
            type: 'SET_SUBTITLES',
            subtitles: { ...subs, style: { ...subs.style, ...tpl.defaultStyle } },
        });

    // AI pass: ask the backend for contextual emojis + keyword highlights and
    // merge them into the active subtitle captions by index. If captions aren't
    // enabled yet we enable them first (same default config as the toggle/
    // EditorView.handleEditWord path) so the AI result has somewhere to land.
    const enhanceWithAI = async () => {
        const base = subs || defaultSubtitleConfig(captions);
        // Only words that are still in the video with their caption showing.
        // Sending cut or hidden words let the AI spend its few emojis on words
        // nobody sees, so the pass looked like it did nothing.
        const fps = framing.source.fps;
        const origin = framing.captionsOriginFrame ?? 0;
        const spoken = (base.captions || [])
            .map((w, i) => ({ w, i }))
            .filter(({ w }) => {
                if (w.captionHidden) return false;
                const mid = origin + Math.round(((w.startMs + w.endMs) / 2000) * fps);
                return sourceToOutputAll(framing, mid, EDITOR_FPS).length > 0;
            });
        if (spoken.length === 0) {
            setEnhanceError('No caption words to enhance.');
            return;
        }
        if (!hasAiKey()) {
            setEnhanceError('Set your AI provider key in Settings to use AI enhancements.');
            return;
        }
        setEnhancing(true);
        setEnhanceError(null);
        try {
            const res = await fetch(getApiUrl('/api/captions/enhance'), {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    ...aiHeaders(),
                },
                body: JSON.stringify({ words: spoken.map(({ w }) => w.text) }),
            });
            if (!res.ok) {
                const txt = await res.text();
                let detail = txt;
                try { detail = JSON.parse(txt).detail || txt; } catch { /* keep raw */ }
                throw new Error(detail || `Request failed (${res.status})`);
            }
            const data = await res.json();
            // Map the AI's positions back to caption indices, and keep only real
            // single emoji in the picker's spelling ("❤" without its variation
            // selector draws as a flat black heart; "fire" or "🔥🔥" aren't one).
            const emojis = {};
            for (const [j, raw] of Object.entries(data.emojis || {})) {
                const emoji = normalizeEmoji(raw);
                const word = spoken[Number(j)];
                if (emoji && word) emojis[word.i] = emoji;
            }
            const highlights = (data.highlights || [])
                .map((j) => spoken[Number(j)]?.i)
                .filter((i) => i !== undefined);
            if (Object.keys(emojis).length === 0 && highlights.length === 0) {
                setEnhanceError('The AI found nothing to add. Try again.');
                return;
            }
            dispatch({ type: 'APPLY_CAPTION_ENHANCEMENTS', emojis, highlights, fallback: subs ? undefined : base });
        } catch (e) {
            setEnhanceError(e.message || 'AI enhancement failed. Try again.');
        } finally {
            setEnhancing(false);
        }
    };

    // Strip every AI/manual emoji + highlight so the user can undo the AI pass
    // without relying on Ctrl+Z.
    const clearEnhancements = () => {
        if (!subs) return;
        const cleaned = subs.captions.map((w) => {
            const { emoji, emojiAnimated, emojiAuto, emojiSpan, highlight, ...rest } = w; // eslint-disable-line no-unused-vars
            return rest;
        });
        dispatch({ type: 'SET_SUBTITLES', subtitles: { ...subs, captions: cleaned } });
        setEnhanceError(null);
    };

    const hasEnhancements =
        !!subs && subs.captions.some((w) => w.emoji || w.highlight);

    const currentId = subs ? resolveTemplateId(subs.style) : null;
    const currentTpl = subs ? getCaptionTemplate(currentId) : null;
    const fontLocked = !!(currentTpl && currentTpl.font);

    const saveDefault = () => {
        saveDefaultCaptionStyle(subs.position, subs.style);
        setSavedDefault(true);
        setTimeout(() => setSavedDefault(false), 2000);
    };

    const SaveDefaultButton = (
        <button
            onClick={saveDefault}
            className="w-full flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg border border-edge bg-surface2/50 text-fg text-[11px] font-medium hover:bg-white/5 transition-colors"
        >
            {savedDefault ? <Check size={13} className="text-viral" /> : <Bookmark size={13} />}
            {savedDefault ? 'Saved as default' : 'Set as default style'}
        </button>
    );

    // --- Customize sub-panel --------------------------------------------------
    if (subs && customizing) {
        const st = subs.style;
        const setEffectParam = (key, v) =>
            setStyle({ effectParams: { ...(st.effectParams || {}), [key]: v } });
        const effUppercase = st.uppercase ?? currentTpl.uppercase ?? false;
        const effShadow = st.shadow ?? 'none';
        const bgOn = (st.bgOpacity ?? 0) > 0;
        return (
            <div className="p-3">
                <div className="flex items-center gap-2 mb-3">
                    <button
                        onClick={() => setCustomizing(false)}
                        className="w-7 h-7 rounded-lg border border-edge bg-surface2/50 flex items-center justify-center text-muted hover:bg-white/5 transition-colors"
                        title="Back to styles"
                    >
                        <ArrowLeft size={14} />
                    </button>
                    <h3 className="text-[11px] font-semibold text-fg truncate uppercase tracking-wide">Customize {currentTpl.label}</h3>
                </div>

                <div className="space-y-3">
                    {/* Font + weight */}
                    <div className="grid grid-cols-2 gap-2">
                        <div>
                            <span className="block text-[11px] text-muted mb-1.5">Font</span>
                            <select
                                value={st.fontFamily}
                                disabled={fontLocked}
                                onChange={(e) => setStyle({ fontFamily: e.target.value })}
                                className="w-full bg-surface2 border border-edge rounded-lg px-2 py-1.5 text-xs text-fg focus:outline-none focus:border-white/30 [color-scheme:dark] disabled:opacity-50"
                            >
                                {FONT_OPTIONS.map((f) => (
                                    <option key={f} value={f}>{f}</option>
                                ))}
                            </select>
                        </div>
                        <div>
                            <span className="block text-[11px] text-muted mb-1.5">Weight</span>
                            <select
                                value={st.fontWeight ?? ''}
                                onChange={(e) => setStyle({ fontWeight: e.target.value ? Number(e.target.value) : undefined })}
                                className="w-full bg-surface2 border border-edge rounded-lg px-2 py-1.5 text-xs text-fg focus:outline-none focus:border-white/30 [color-scheme:dark]"
                            >
                                {WEIGHTS.map((w) => (
                                    <option key={w.l} value={w.v}>{w.l}</option>
                                ))}
                            </select>
                        </div>
                    </div>
                    {fontLocked && (
                        <p className="text-[10px] text-zinc-500 -mt-2">This effect uses its own font ({currentTpl.font}).</p>
                    )}

                    {/* Uppercase */}
                    <div>
                        <span className="block text-[11px] text-muted mb-1.5">Uppercase</span>
                        <Toggle value={effUppercase} onChange={(v) => setStyle({ uppercase: v })} />
                    </div>

                    {/* Size */}
                    <div>
                        <span className="block text-[11px] text-muted mb-1.5">
                            Size <span className="text-zinc-500 tabular-nums">({st.fontSize})</span>
                        </span>
                        <input
                            type="range"
                            min={32}
                            max={96}
                            value={st.fontSize}
                            onChange={(e) => setStyle({ fontSize: Number(e.target.value) })}
                            className="w-full accent-white"
                        />
                    </div>

                    {/* Colors */}
                    <ColorField label="Text color" value={st.fontColor} presets={TEXT_PRESETS} onChange={(c) => setStyle({ fontColor: c })} />
                    <ColorField label="Highlight (active word)" value={st.highlightColor} presets={HIGHLIGHTS} onChange={(c) => setStyle({ highlightColor: c })} />

                    {/* Stroke / outline */}
                    <div>
                        <span className="block text-[11px] text-muted mb-1.5">
                            Outline <span className="text-zinc-500 tabular-nums">({st.borderWidth ?? 0}px)</span>
                        </span>
                        <div className="flex items-center gap-3">
                            <label className="relative w-8 h-8 rounded-lg border border-edge cursor-pointer overflow-hidden shrink-0" title="Outline color">
                                <div className="w-full h-full" style={{ backgroundColor: st.borderColor || '#000000' }} />
                                <input type="color" value={toHex(st.borderColor)} onChange={(e) => setStyle({ borderColor: e.target.value })} className="absolute inset-0 opacity-0 cursor-pointer" />
                            </label>
                            <input
                                type="range"
                                min={0}
                                max={10}
                                value={st.borderWidth ?? 0}
                                onChange={(e) => setStyle({ borderWidth: Number(e.target.value) })}
                                className="flex-1 accent-white"
                            />
                        </div>
                    </div>

                    {/* Drop shadow */}
                    <div>
                        <span className="block text-[11px] text-muted mb-1.5">Drop shadow</span>
                        <Seg options={SHADOW_OPTIONS} value={effShadow} onChange={(v) => setStyle({ shadow: v })} />
                        {effShadow !== 'none' && (
                            <div className="mt-2">
                                <ColorField label="Shadow color" value={st.shadowColor ?? '#000000'} presets={TEXT_PRESETS} onChange={(c) => setStyle({ shadowColor: c })} />
                            </div>
                        )}
                    </div>

                    {/* Glow */}
                    <div>
                        <div className="flex items-center justify-between mb-1.5">
                            <span className="text-[11px] text-muted">Glow</span>
                            <label className="relative inline-flex items-center cursor-pointer">
                                <input
                                    type="checkbox"
                                    checked={st.glow === true}
                                    onChange={(e) => setStyle({ glow: e.target.checked })}
                                    className="sr-only peer"
                                />
                                <div className="w-9 h-5 bg-surface2 border border-edge rounded-full peer peer-checked:bg-viral/70 after:content-[''] after:absolute after:top-[3px] after:left-[3px] after:bg-white after:rounded-full after:h-3.5 after:w-3.5 after:transition-all peer-checked:after:translate-x-4" />
                            </label>
                        </div>
                        {st.glow && (
                            <div className="space-y-3">
                                <ColorField label="Glow color" value={st.glowColor ?? '#FFFFFF'} presets={TEXT_PRESETS} onChange={(c) => setStyle({ glowColor: c })} />
                                <RangeRow label="Intensity" value={st.glowIntensity ?? 30} min={0} max={100} onChange={(v) => setStyle({ glowIntensity: v })} />
                            </div>
                        )}
                    </div>

                    {/* Caption layout + spacing */}
                    <div className="pt-2 border-t border-edge/60 space-y-4">
                        <RangeRow
                            label="Display words"
                            value={st.maxWords ?? currentTpl.grouping?.maxWords ?? 4}
                            min={1}
                            max={6}
                            onChange={(v) => setStyle({ maxWords: v })}
                        />
                        <RangeRow
                            label="Letter spacing"
                            value={st.letterSpacing ?? 0}
                            min={-0.05}
                            max={0.6}
                            step={0.01}
                            fmt={(v) => `${Number(v).toFixed(2)}em`}
                            onChange={(v) => setStyle({ letterSpacing: v })}
                        />
                        <RangeRow
                            label="Word spacing"
                            value={st.wordSpacing ?? 1}
                            min={0.5}
                            max={5}
                            step={0.1}
                            fmt={(v) => `${Number(v).toFixed(1)}×`}
                            onChange={(v) => setStyle({ wordSpacing: v })}
                        />
                        <div>
                            <span className="block text-[11px] text-muted mb-1.5">Punctuation</span>
                            <Toggle value={st.punctuation === true} onChange={(v) => setStyle({ punctuation: v })} />
                        </div>
                        <div>
                            <span className="block text-[11px] text-muted mb-1.5">Word stacking</span>
                            <Toggle
                                value={st.verticalStack ?? currentTpl.id === 'podcast'}
                                onChange={(v) => setStyle({ verticalStack: v })}
                                yes="Vertical"
                                no="Horizontal"
                            />
                        </div>
                    </div>

                    {/* Animation */}
                    <div className="grid grid-cols-2 gap-3">
                        <div>
                            <span className="block text-[11px] text-muted mb-1.5">Caption animation</span>
                            <select
                                value={st.captionAnimation ?? 'none'}
                                onChange={(e) => setStyle({ captionAnimation: e.target.value })}
                                className="w-full bg-surface2 border border-edge rounded-lg px-2 py-1.5 text-xs text-fg focus:outline-none focus:border-white/30 [color-scheme:dark]"
                            >
                                {CAPTION_ANIM_OPTIONS.map((o) => (
                                    <option key={o.v} value={o.v}>{o.l}</option>
                                ))}
                            </select>
                        </div>
                        <div>
                            <span className="block text-[11px] text-muted mb-1.5">Word animation</span>
                            <select
                                value={st.wordAnimation ?? 'none'}
                                onChange={(e) => setStyle({ wordAnimation: e.target.value })}
                                className="w-full bg-surface2 border border-edge rounded-lg px-2 py-1.5 text-xs text-fg focus:outline-none focus:border-white/30 [color-scheme:dark]"
                            >
                                {WORD_ANIM_OPTIONS.map((o) => (
                                    <option key={o.v} value={o.v}>{o.l}</option>
                                ))}
                            </select>
                        </div>
                    </div>

                    {/* Emoji overlays */}
                    <div className="pt-2 border-t border-edge/60 space-y-3">
                        {/* Regular vs animated is chosen per emoji in the picker,
                            not set here — one less place to go before you can see
                            what you are picking. */}
                        <div>
                            <span className="block text-[11px] text-muted mb-1.5">Emoji placement</span>
                            <Seg
                                options={EMOJI_PLACEMENTS}
                                value={st.emojiPlacement ?? 'above-word'}
                                onChange={(v) => setStyle({ emojiPlacement: v })}
                            />
                        </div>
                        <div className="grid grid-cols-2 gap-3">
                            <div>
                                <span className="block text-[11px] text-muted mb-1.5">Emoji motion</span>
                                <select
                                    value={st.emojiAnimation ?? 'pop-in'}
                                    onChange={(e) => setStyle({ emojiAnimation: e.target.value })}
                                    className="w-full bg-surface2 border border-edge rounded-lg px-2 py-1.5 text-xs text-fg focus:outline-none focus:border-white/30 [color-scheme:dark]"
                                >
                                    {EMOJI_ANIM_OPTIONS.map((o) => (
                                        <option key={o.v} value={o.v}>{o.l}</option>
                                    ))}
                                </select>
                            </div>
                            <RangeRow
                                label="Emoji size"
                                value={st.emojiSize ?? DEFAULT_EMOJI_SIZE}
                                min={0.5}
                                max={4}
                                step={0.1}
                                fmt={(v) => `${Number(v).toFixed(1)}×`}
                                onChange={(v) => setStyle({ emojiSize: v })}
                            />
                        </div>
                        {/* Spacing only matters for above/below overlays. */}
                        {(st.emojiPlacement ?? 'above-word') !== 'inline' &&
                            (st.emojiPlacement ?? 'above-word') !== 'none' && (
                            <RangeRow
                                label="Emoji spacing"
                                value={st.emojiGap ?? 0.2}
                                min={0}
                                max={1}
                                step={0.05}
                                fmt={(v) => `${Math.round(Number(v) * 100)}%`}
                                onChange={(v) => setStyle({ emojiGap: v })}
                            />
                        )}
                    </div>

                    {/* Per-style tunables (e.g. typewriter/matrix speed) */}
                    {currentTpl.extras?.map((ex) => (
                        <RangeRow
                            key={ex.key}
                            label={ex.label}
                            value={st.effectParams?.[ex.key] ?? ex.default}
                            min={ex.min}
                            max={ex.max}
                            step={ex.step}
                            fmt={(v) => `${Number(v).toFixed(1)}×`}
                            onChange={(v) => setEffectParam(ex.key, v)}
                        />
                    ))}

                    {/* Background box */}
                    <div>
                        <div className="flex items-center justify-between mb-1.5">
                            <span className="text-[11px] text-muted">Background box</span>
                            <label className="relative inline-flex items-center cursor-pointer">
                                <input
                                    type="checkbox"
                                    checked={bgOn}
                                    onChange={(e) => setStyle({ bgOpacity: e.target.checked ? 0.5 : 0 })}
                                    className="sr-only peer"
                                />
                                <div className="w-9 h-5 bg-surface2 border border-edge rounded-full peer peer-checked:bg-viral/70 after:content-[''] after:absolute after:top-[3px] after:left-[3px] after:bg-white after:rounded-full after:h-3.5 after:w-3.5 after:transition-all peer-checked:after:translate-x-4" />
                            </label>
                        </div>
                        {bgOn && (
                            <div className="flex items-center gap-3">
                                <label className="relative w-8 h-8 rounded-lg border border-edge cursor-pointer overflow-hidden shrink-0" title="Background color">
                                    <div className="w-full h-full" style={{ backgroundColor: st.bgColor || '#000000' }} />
                                    <input type="color" value={toHex(st.bgColor)} onChange={(e) => setStyle({ bgColor: e.target.value })} className="absolute inset-0 opacity-0 cursor-pointer" />
                                </label>
                                <input
                                    type="range"
                                    min={10}
                                    max={100}
                                    value={Math.round((st.bgOpacity ?? 0) * 100)}
                                    onChange={(e) => setStyle({ bgOpacity: Number(e.target.value) / 100 })}
                                    className="flex-1 accent-white"
                                />
                                <span className="text-[10px] text-zinc-500 tabular-nums w-8 text-right">{Math.round((st.bgOpacity ?? 0) * 100)}%</span>
                            </div>
                        )}
                    </div>

                    {/* Caption placement (scope + position) */}
                    {placementSection}

                    {/* Word stacking — vertical (column) vs horizontal (wrapped row).
                        Default vertical for Podcast (emphasis-aware stack), horizontal otherwise. */}
                    <div>
                        <span className="block text-[11px] text-muted mb-1.5">Word stacking</span>
                        <Toggle
                            value={st.verticalStack ?? currentTpl.id === 'podcast'}
                            onChange={(v) => setStyle({ verticalStack: v })}
                            yes="Vertical"
                            no="Horizontal"
                        />
                    </div>

                    {SaveDefaultButton}
                </div>
            </div>
        );
    }

    // --- Grid mode ------------------------------------------------------------
    return (
        <div className="p-3">
            <div className="flex items-center justify-between mb-3">
                <h3 className="text-[11px] font-semibold text-fg uppercase tracking-wide">Captions</h3>
                <label className="relative inline-flex items-center cursor-pointer">
                    <input
                        type="checkbox"
                        checked={!!subs}
                        disabled={captions.length === 0}
                        onChange={(e) =>
                            dispatch({
                                type: 'SET_SUBTITLES',
                                subtitles: e.target.checked ? defaultSubtitleConfig(captions) : null,
                            })
                        }
                        className="sr-only peer"
                    />
                    <div className="w-9 h-5 bg-surface2 border border-edge rounded-full peer peer-checked:bg-viral/70 after:content-[''] after:absolute after:top-[3px] after:left-[3px] after:bg-white after:rounded-full after:h-3.5 after:w-3.5 after:transition-all peer-checked:after:translate-x-4" />
                </label>
            </div>

            {captions.length === 0 ? (
                <p className="text-xs text-muted">No transcript available, so captions can't be generated for this clip.</p>
            ) : !subs ? (
                <p className="text-xs text-muted flex items-start gap-1.5">
                    <Type size={13} className="mt-0.5 shrink-0" />
                    Turn captions on to burn word-level subtitles into the clip.
                </p>
            ) : (
                <div className="space-y-3">
                    {/* Effect templates */}
                    <div>
                        <span className="flex items-center gap-1 text-[11px] text-muted mb-1.5">
                            <Sparkles size={11} /> Effects
                        </span>
                        <div className="grid grid-cols-3 gap-1.5">
                            {EFFECT_TEMPLATES.map((t) => (
                                <TemplateButton
                                    key={t.id}
                                    tpl={t}
                                    active={currentId === t.id}
                                    onClick={() => applyTemplate(t)}
                                    onCustomize={() => setCustomizing(true)}
                                />
                            ))}
                        </div>
                    </div>

                    {/* Classic templates */}
                    <div>
                        <span className="block text-[11px] text-muted mb-1.5">Classic</span>
                        <div className="grid grid-cols-3 gap-1.5">
                            {CLASSIC_TEMPLATES.map((t) => (
                                <TemplateButton
                                    key={t.id}
                                    tpl={t}
                                    active={currentId === t.id}
                                    onClick={() => applyTemplate(t)}
                                    onCustomize={() => setCustomizing(true)}
                                />
                            ))}
                        </div>
                    </div>

                    {/* Customize entry */}
                    <button
                        onClick={() => setCustomizing(true)}
                        className="w-full flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg border border-viral/40 bg-viral/10 text-fg text-[11px] font-medium hover:bg-viral/20 transition-colors"
                    >
                        <Pencil size={13} />
                        Customize {currentTpl?.label}
                    </button>

                    {/* AI emoji & keyword highlights */}
                    <div>
                        <span className="block text-[11px] text-muted mb-1.5">AI enhance</span>
                        <button
                            onClick={enhanceWithAI}
                            disabled={enhancing}
                            className="w-full flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg border border-viral/40 bg-viral/15 text-fg text-[11px] font-medium hover:bg-viral/25 transition-colors disabled:opacity-60 disabled:cursor-not-allowed"
                        >
                            {enhancing ? <Loader2 size={13} className="animate-spin" /> : <Wand2 size={13} />}
                            {enhancing ? 'Enhancing…' : 'AI Emoji & Keywords'}
                        </button>
                        {hasEnhancements && !enhancing && (
                            <button
                                onClick={clearEnhancements}
                                className="mt-1.5 w-full flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg border border-edge bg-surface2/50 text-muted text-[11px] hover:bg-white/5 transition-colors"
                            >
                                <Eraser size={12} />
                                Clear emojis/highlights
                            </button>
                        )}
                        {enhanceError && (
                            <p className="text-[10px] text-red-400 mt-1.5">{enhanceError}</p>
                        )}
                        <p className="text-[10px] text-zinc-500 mt-1.5">
                            Auto-inserts fitting emojis and highlights key words.
                        </p>
                    </div>

                    {/* Caption placement (scope + position) */}
                    {placementSection}

                    {/* Quick size */}
                    <div>
                        <span className="block text-[11px] text-muted mb-1.5">
                            Size <span className="text-zinc-500 tabular-nums">({subs.style.fontSize})</span>
                        </span>
                        <input
                            type="range"
                            min={32}
                            max={96}
                            value={subs.style.fontSize}
                            onChange={(e) => setStyle({ fontSize: Number(e.target.value) })}
                            className="w-full accent-white"
                        />
                    </div>
                </div>
            )}
        </div>
    );
}

// Memoized: re-renders only when its own props change, not on every editor
// dispatch or tab switch (props from EditorView are stable).
export default React.memo(CaptionsPanel);
