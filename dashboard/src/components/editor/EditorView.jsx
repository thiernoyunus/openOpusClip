import { useEffect, useMemo, useRef, useState, useCallback } from 'react';
import { Loader2, AlertCircle, Captions, Crosshair, Sparkles, Type, Clapperboard, ChevronRight, ChevronDown, Check, Smartphone } from 'lucide-react';
import { getApiUrl } from '../../config';
import useEditorState, { defaultSubtitleConfig, loadDefaultCaptionStyle, tracksInClip, LAYOUT_PANELS } from './useEditorState';
import { outputDurationFrames, outputToSource, placedClips } from '@remotion-src/lib/edl';
import EditorTopBar from './EditorTopBar';
import EditorCanvas, { EDITOR_FPS } from './EditorCanvas';
import { SOCIAL_PLATFORMS, isSocialPlatform } from './socialPreviewLayout';
import EditorTimeline from './EditorTimeline';
import EditorToolRail from './EditorToolRail';
import TranscriptPanel from './TranscriptPanel';
import CaptionsPanel from './CaptionsPanel';
import TransitionsPanel from './TransitionsPanel';
import TextPanel from './TextPanel';
import MediaPanel from './MediaPanel';
import ExtendClipModal from './ExtendClipModal';
import { getPhase, runTourPhase, stopTour } from '../../lib/platformTour.js';
import { renderClipOnServer, applyRender } from '../../lib/renderClip';
import { captureError, track } from '../../analytics';
import { aiHeaders } from '../../lib/aiSettings';
import { readErrorMessage } from '../../lib/readErrorMessage';

const LAYOUT_LABEL = {
    fill: 'Fill',
    fit: 'Fit',
    split: 'Split',
    three: 'Three',
    four: 'Four',
    screenshare: 'ScreenShare',
    gameplay: 'Gameplay',
};

const LAYOUT_OPTIONS = ['fill', 'fit', 'split', 'three', 'four', 'screenshare', 'gameplay'];

const ASPECT_OPTIONS = [
    { label: 'Portrait (9:16)', width: 1080, height: 1920 },
    { label: 'Square (1:1)', width: 1080, height: 1080 },
    { label: 'Landscape (16:9)', width: 1920, height: 1080 },
    { label: 'Instagram (4:5)', width: 1080, height: 1350 },
];

/** Save a video URL to the browser's Downloads folder (fetch→blob→<a download>). */
async function downloadVideo(url, filename) {
    try {
        const res = await fetch(url);
        if (!res.ok) throw new Error('fetch failed');
        const blobUrl = window.URL.createObjectURL(await res.blob());
        const a = document.createElement('a');
        a.style.display = 'none';
        a.href = blobUrl;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        window.URL.revokeObjectURL(blobUrl);
        document.body.removeChild(a);
    } catch {
        window.open(url, '_blank'); // ponytail: last-resort, opens in a tab
    }
}

const TABS = [
    { id: 'captions', label: 'Captions', icon: Captions },
    { id: 'media', label: 'Media', icon: Clapperboard },
    { id: 'transitions', label: 'Transitions', icon: Sparkles },
    { id: 'text', label: 'Text', icon: Type },
];


const SOCIAL_PREVIEW_KEY = 'editor_social_preview';

function MiniLayoutIcon({ layout }) {
    const cell = 'bg-zinc-500 rounded-[1px]';
    if (layout === 'fill') return <div className={`w-3 h-4 ${cell}`} />;
    if (layout === 'fit') return <div className="w-4 h-3 border border-zinc-500 rounded-[1px]" />;
    if (layout === 'split') return <div className="w-4 h-4 grid grid-rows-2 gap-px"><div className={cell} /><div className={cell} /></div>;
    if (layout === 'three') return <div className="w-4 h-4 grid grid-rows-3 gap-px"><div className={cell} /><div className={cell} /><div className={cell} /></div>;
    if (layout === 'four') return <div className="w-4 h-4 grid grid-cols-2 gap-px"><div className={cell} /><div className={cell} /><div className={cell} /><div className={cell} /></div>;
    return <div className="w-4 h-4 border border-zinc-500 rounded-[1px]" />;
}

function AspectIcon({ width, height }) {
    const vertical = height > width;
    const square = height === width;
    return (
        <span
            className={`inline-block border border-current rounded-[1px] opacity-80 ${
                square ? 'w-3 h-3' : vertical ? 'w-2 h-4' : 'w-4 h-2'
            }`}
        />
    );
}

function EditorCanvasControls({ framing, selectedIds, trackerOn, onToggleTracker, dispatch, playerRef, socialPlatform, onSocialPlatform }) {
    const [aspectOpen, setAspectOpen] = useState(false);
    const [layoutOpen, setLayoutOpen] = useState(false);
    const [socialOpen, setSocialOpen] = useState(false);
    const [globalOpen, setGlobalOpen] = useState(false);
    const controlsRef = useRef(null);
    const selected = framing.clips.filter((c) => selectedIds.includes(c.id));
    const primary = selected[0] || framing.clips[0];
    const activeLayout = primary?.layout || 'fill';
    const selectedForRules = selected.length ? selected : primary ? [primary] : [];
    const peopleAvailable = selectedForRules.length
        ? Math.min(...selectedForRules.map((c) => tracksInClip(framing, c).length))
        : 0;
    const globalPeopleAvailable = framing.clips.length
        ? Math.min(...framing.clips.map((c) => tracksInClip(framing, c).length))
        : 0;
    const outW = framing.outputWidth ?? 1080;
    const outH = framing.outputHeight ?? 1920;
    const is916 = Math.abs(outW / outH - 9 / 16) < 0.01;
    const fitMatchesFill = Math.abs((framing.source.width / framing.source.height) - (outW / outH)) < 0.01;
    const currentAspect = ASPECT_OPTIONS.find((a) => a.width === outW && a.height === outH) || ASPECT_OPTIONS[0];

    const applyLayout = (layout, global = false) => {
        const clipIds = selected.length ? selectedIds : primary ? [primary.id] : [];
        if (!global && !selected.length && primary) dispatch({ type: 'SELECT', id: primary.id, multi: false });
        dispatch({ type: 'SET_LAYOUT', layout, global, clipIds });
        if (!global && primary) {
            const outFrame = placedClips(framing, EDITOR_FPS).find((p) => p.clip.id === primary.id)?.outStart;
            if (outFrame !== undefined) {
                playerRef.current?.pause();
                playerRef.current?.seekTo(outFrame);
            }
        }
        setLayoutOpen(false);
        setGlobalOpen(false);
    };

    useEffect(() => {
        if (!aspectOpen && !layoutOpen && !socialOpen) return;
        const onPointerDown = (e) => {
            if (!controlsRef.current?.contains(e.target)) {
                setAspectOpen(false);
                setLayoutOpen(false);
                setGlobalOpen(false);
                setSocialOpen(false);
            }
        };
        window.addEventListener('pointerdown', onPointerDown);
        return () => window.removeEventListener('pointerdown', onPointerDown);
    }, [aspectOpen, layoutOpen, socialOpen]);

    const layoutRows = (global = false) => (
        <div className="py-1">
            {LAYOUT_OPTIONS.map((id) => {
                const needed = LAYOUT_PANELS[id] || 1;
                const availablePeople = global ? globalPeopleAvailable : peopleAvailable;
                const targetClips = global ? framing.clips : selectedForRules;
                const disabled = needed > 1 && availablePeople < needed;
                const active = targetClips.length
                    ? targetClips.every((c) => c.layout === id)
                    : activeLayout === id;
                return (
                    <button
                        key={`${global ? 'g' : 'c'}-${id}`}
                        disabled={disabled}
                        onClick={() => applyLayout(id, global)}
                        className={`w-full h-8 px-3 flex items-center gap-2 text-xs text-left transition-colors ${
                            disabled
                                ? 'text-zinc-600 cursor-not-allowed'
                                : 'text-zinc-300 hover:bg-white/5 hover:text-fg'
                        }`}
                    >
                        <MiniLayoutIcon layout={id} />
                        <span className="flex-1">{LAYOUT_LABEL[id] || id}{id === 'fit' && fitMatchesFill ? ' (same as Fill)' : ''}</span>
                        {active && !disabled && <Check size={13} />}
                    </button>
                );
            })}
        </div>
    );

    return (
        <div ref={controlsRef} className="relative z-30 flex items-center justify-center gap-4 text-[12px] text-zinc-400">
            <div className="relative">
                <button
                    type="button"
                    onClick={() => { setAspectOpen((v) => !v); setLayoutOpen(false); setGlobalOpen(false); setSocialOpen(false); }}
                    className="h-8 px-2.5 rounded-lg hover:bg-white/[0.05] flex items-center gap-1.5 text-zinc-300 focus-visible:outline-none"
                    aria-haspopup="menu"
                    aria-expanded={aspectOpen}
                >
                    <AspectIcon width={outW} height={outH} />
                    <span className="tabular-nums">{currentAspect.label.match(/\d+:\d+/)?.[0] || '9:16'}</span>
                    <ChevronDown size={12} className="opacity-60" />
                </button>
                {aspectOpen && (
                    <div className="absolute left-0 top-full mt-1 w-48 rounded-lg border border-white/[0.08] bg-[#1a1a1d] shadow-xl py-1 z-50">
                        {ASPECT_OPTIONS.map((opt) => {
                            const active = opt.width === outW && opt.height === outH;
                            return (
                                <button
                                    type="button"
                                    key={opt.label}
                                    onClick={() => {
                                        if (!active) {
                                            dispatch({
                                                type: 'SET_ASPECT',
                                                outputWidth: opt.width,
                                                outputHeight: opt.height,
                                            });
                                        }
                                        setAspectOpen(false);
                                    }}
                                    className={`w-full h-9 px-3 flex items-center gap-2 text-xs text-left transition-colors ${
                                        active
                                            ? 'text-white bg-white/[0.06]'
                                            : 'text-zinc-300 hover:bg-white/[0.05] hover:text-white'
                                    }`}
                                >
                                    <AspectIcon width={opt.width} height={opt.height} />
                                    <span className="flex-1">{opt.label}</span>
                                    {active && <Check size={13} className="text-zinc-200" />}
                                </button>
                            );
                        })}
                    </div>
                )}
            </div>

            <div className="relative">
                <button
                    type="button"
                    onClick={() => { setLayoutOpen((v) => !v); setAspectOpen(false); setGlobalOpen(false); setSocialOpen(false); }}
                    className="h-8 px-2.5 rounded-lg hover:bg-white/[0.05] flex items-center gap-1.5 text-zinc-300 focus-visible:outline-none"
                    aria-haspopup="menu"
                    aria-expanded={layoutOpen}
                >
                    <MiniLayoutIcon layout={activeLayout} />
                    <span className="text-zinc-500">Layout:</span>
                    <span className="text-zinc-200">{LAYOUT_LABEL[activeLayout] || activeLayout}</span>
                    <ChevronDown size={12} className="opacity-60" />
                </button>
                {layoutOpen && (
                    <div className="absolute left-0 top-full mt-1 w-52 rounded-lg border border-white/[0.08] bg-[#1a1a1d] shadow-xl py-1 z-50">
                        {!is916 ? (
                            <p className="px-3 py-2.5 text-[11px] text-zinc-400 leading-snug">
                                Fill / Split / Fit only apply to <span className="text-zinc-200">9:16</span>.
                                This ratio shows the source scene (full width or speaker crop).
                            </p>
                        ) : (
                            <>
                                <div className="relative" onMouseLeave={() => setGlobalOpen(false)}>
                                    <button
                                        type="button"
                                        onMouseEnter={() => setGlobalOpen(true)}
                                        onFocus={() => setGlobalOpen(true)}
                                        className="w-full h-9 px-3 flex items-center gap-2 text-xs text-left text-zinc-300 hover:bg-white/5"
                                    >
                                        <span className="flex-1">Global layout settings</span>
                                        <ChevronRight size={13} />
                                    </button>
                                    {globalOpen && (
                                        <div
                                            className="absolute left-full top-0 ml-1 w-36 rounded-lg border border-white/[0.08] bg-[#1a1a1d] shadow-xl"
                                        >
                                            {layoutRows(true)}
                                        </div>
                                    )}
                                </div>
                                <div className="px-3 pt-2 pb-1 text-[10px] text-zinc-500">Current layout</div>
                                {layoutRows(false)}
                            </>
                        )}
                    </div>
                )}
            </div>

            {/* Preview on social media: draws TikTok / Shorts / Reels' own
                buttons and text over the preview, on a real phone shape. */}
            <div className="relative">
                <button
                    type="button"
                    onClick={() => { setSocialOpen((v) => !v); setAspectOpen(false); setLayoutOpen(false); setGlobalOpen(false); }}
                    title="Preview your video for social media"
                    className={`h-8 px-2.5 rounded-lg flex items-center gap-1.5 focus-visible:outline-none ${
                        socialPlatform ? 'bg-white/[0.06] text-zinc-100' : 'text-zinc-300 hover:bg-white/[0.05]'
                    }`}
                    aria-haspopup="menu"
                    aria-expanded={socialOpen}
                    data-social-preview-toggle
                >
                    <Smartphone size={13} />
                    <span>{SOCIAL_PLATFORMS.find((p) => p.id === socialPlatform)?.label || 'App view'}</span>
                    <ChevronDown size={12} className="opacity-60" />
                </button>
                {socialOpen && (
                    <div className="absolute left-1/2 -translate-x-1/2 top-full mt-1 w-64 rounded-lg border border-white/[0.08] bg-[#1a1a1d] shadow-xl py-1 z-50" role="menu">
                        <div className="px-3 pt-2 pb-1.5">
                            <div className="text-[12px] font-medium text-zinc-100">Preview your video for social media</div>
                            <div className="text-[11px] text-zinc-500 leading-snug mt-0.5">
                                Shows the app's buttons and text on an iPhone screen, so you can keep captions clear of them.
                            </div>
                        </div>
                        {[...SOCIAL_PLATFORMS, { id: null, label: 'None' }].map((opt) => {
                            const active = (socialPlatform || null) === opt.id;
                            return (
                                <button
                                    type="button"
                                    role="menuitemradio"
                                    aria-checked={active}
                                    key={opt.id || 'none'}
                                    onClick={() => { onSocialPlatform(opt.id); setSocialOpen(false); }}
                                    className={`w-full h-9 px-3 flex items-center gap-2 text-xs text-left transition-colors ${
                                        opt.id ? '' : 'border-t border-white/[0.06] mt-1'
                                    } ${active ? 'text-white bg-white/[0.06]' : 'text-zinc-300 hover:bg-white/[0.05] hover:text-white'}`}
                                >
                                    <span className="flex-1">{opt.label}</span>
                                    {active && <Check size={13} className="text-zinc-200" />}
                                </button>
                            );
                        })}
                    </div>
                )}
            </div>

            <button
                onClick={onToggleTracker}
                title="Click a person on the canvas to track them"
                className={`h-7 px-2 rounded-md flex items-center gap-1.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-viral/50 ${
                    trackerOn ? 'bg-viral/15 text-viral' : 'hover:bg-white/5'
                }`}
            >
                <Crosshair size={13} />
                Tracker: {trackerOn ? 'ON' : 'OFF'}
            </button>
        </div>
    );
}

/**
 * Full-screen clip editor (docs/video-editor-plan.md Phases 3-6).
 * Loads the clip's framing.json, transcript, and 16:9 source; previews the
 * reframe + captions live in a Remotion Player; per-segment layout editing,
 * caption styling, transcript-based seeking and word editing.
 */
export default function EditorView({ clip, index, jobId, onClose, onExported }) {
    const [state, dispatch] = useEditorState();
    const [loadError, setLoadError] = useState(null);
    const [actionError, setActionError] = useState(null);
    const [saving, setSaving] = useState(false);
    const [exporting, setExporting] = useState(false);
    const [exportProgress, setExportProgress] = useState(0);
    useEffect(() => {
        track('editor_opened', { entry_category: 'clip' });
    }, []);
    // Platform tour: the editor leg runs when the flow arms the editor phase.
    // Waits for framing to load so the timeline exists before highlighting it.
    useEffect(() => {
        if (getPhase() !== 'editor' || !state.framing) return;
        runTourPhase('editor');
        return () => stopTour();
    }, [state.framing]);
    // Local transcript-panel copy of the captions. Once framing.subtitles
    // exists, the effect below keeps this synced FROM it — subtitles.captions
    // is the actual undo/redo-tracked source of truth (via the reducer's
    // history), so a word edit / captionHidden toggle only needs to dispatch;
    // Undo then reverts both the render data AND this display copy together,
    // instead of this copy staying stuck on the pre-undo value.
    const [captions, setCaptions] = useState(() => clip.transcript_captions || clip.transcriptCaptions || []);
    useEffect(() => {
        const subCaptions = state.framing?.subtitles?.captions;
        if (subCaptions) setCaptions(subCaptions);
    }, [state.framing?.subtitles?.captions]);
    const [activeTab, setActiveTab] = useState('captions');
    // Which media asset a timeline click asked the Media panel to focus.
    const [mediaFocus, setMediaFocus] = useState(null);
    // Right tool panel is collapsed by default (max canvas space); a rail click
    // opens it, clicking the active tool (or the header chevron) collapses it.
    const [panelOpen, setPanelOpen] = useState(false);
    const [trackerOn, setTrackerOn] = useState(false);
    // Social-media app view over the preview (editor-only, never exported).
    // Remembered across clips so it stays on while you work through a batch.
    const [socialPlatform, setSocialPlatformState] = useState(() => {
        try {
            const v = localStorage.getItem(SOCIAL_PREVIEW_KEY);
            return isSocialPlatform(v) ? v : null;
        } catch {
            return null;
        }
    });
    const setSocialPlatform = (id) => {
        setSocialPlatformState(id);
        try {
            if (id) localStorage.setItem(SOCIAL_PREVIEW_KEY, id);
            else localStorage.removeItem(SOCIAL_PREVIEW_KEY);
        } catch {
            // storage unavailable: keep it for this session only
        }
        if (id) track('editor_social_preview_shown', { social_app: id });
    };
    // "Extend a clip": modal open + a background flag while the appended section
    // is being cut/concatenated on the server (editing stays usable meanwhile).
    const [showExtendModal, setShowExtendModal] = useState(false);
    // Where the extend was initiated from: { afterClipId, sec } — sec is the
    // ORIGINAL-video second the picker should scroll to (Opus-style), and the
    // added section is inserted after afterClipId (null = after selection/end).
    const [extendCtx, setExtendCtx] = useState(null);
    const [extending, setExtending] = useState(false);
    // Caption placement scope: 'all' = drag/preset edits the global subtitle
    // position (every clip); 'clip' = edits only the clip at the playhead.
    const [captionScope, setCaptionScope] = useState('all');
    const playerRef = useRef(null);

    const framingUrl = clip.framing_url ? getApiUrl(clip.framing_url) : null;
    // Bumped after an Extend rewrites _source.mp4 on disk, so the player drops
    // its cached copy of the old (shorter) file and can seek into the new frames.
    const [sourceVersion, setSourceVersion] = useState(0);
    const sourceUrl = clip.source_url
        ? getApiUrl(clip.source_url) + (sourceVersion ? `?v=${sourceVersion}` : '')
        : null;

    useEffect(() => {
        if (!framingUrl) {
            setLoadError('This clip has no framing data. Reprocess the video to enable editing.');
            return;
        }
        let cancelled = false;
        fetch(framingUrl)
            .then((res) => {
                if (!res.ok) throw new Error(`Failed to load framing data (${res.status})`);
                return res.json();
            })
            .then((framing) => {
                if (cancelled) return;
                if (!framing || !framing.source || !(framing.clips || framing.segments)) {
                    throw new Error('Framing data is malformed.');
                }
                dispatch({ type: 'LOAD', framing });
            })
            .catch((e) => {
                if (!cancelled) setLoadError(e.message);
            });
        return () => {
            cancelled = true;
        };
    }, [framingUrl, dispatch]);

    // Word-level transcript for the transcript panel and captions
    useEffect(() => {
        if (jobId == null || index == null) return;
        let cancelled = false;
        fetch(getApiUrl(`/api/clip/${jobId}/${index}/transcript`))
            .then((res) => (res.ok ? res.json() : null))
            .then((data) => {
                if (!cancelled && data?.captions) setCaptions(data.captions);
            })
            .catch(() => {}); // transcript is optional — editor works without it
        return () => {
            cancelled = true;
        };
    }, [jobId, index]);

    // Auto-enable captions on a clip's first open when the user chose a caption
    // preset at upload (enabled === true). Fires once; SET_SUBTITLES marks the
    // framing captionsInitialized so a deliberate later "off" sticks.
    const autoEnabledRef = useRef(false);
    useEffect(() => {
        if (autoEnabledRef.current) return;
        const f = state.framing;
        if (!f || f.subtitles || f.captionsInitialized) return;
        if (captions.length === 0) return;
        if (loadDefaultCaptionStyle()?.enabled !== true) return;
        autoEnabledRef.current = true;
        dispatch({ type: 'SET_SUBTITLES', subtitles: defaultSubtitleConfig(captions) });
    }, [state.framing, captions, dispatch]);

    const handleEditWord = useCallback(
        (wordIndex, edit) => {
            const patch = typeof edit === 'string' ? { text: edit } : edit;
            setCaptions((prev) => prev.map((w, i) => (i === wordIndex ? { ...w, ...patch } : w)));
            if (state.framing?.subtitles) {
                dispatch({ type: 'EDIT_CAPTION_WORD', index: wordIndex, patch });
            } else if (state.framing) {
                // Editing a caption implies wanting captions: enable with the edit applied
                const edited = captions.map((w, i) => (i === wordIndex ? { ...w, ...patch } : w));
                dispatch({ type: 'SET_SUBTITLES', subtitles: defaultSubtitleConfig(edited) });
            }
        },
        [state.framing, captions, dispatch]
    );

    // "Remove caption only" / "Restore caption": flag word(s) captionHidden so
    // the burned-in captions drop them while the video/audio stays. Mirrors the
    // flag onto the local transcript (dimmed display) and the subtitle track (by
    // index) exactly like a per-word edit. Enabling captions first if needed so
    // the flag persists into the framing.
    const handleSetCaptionHidden = useCallback((indices, hidden) => {
        const set = new Set(indices);
        setCaptions((prev) => prev.map((w, i) => (set.has(i) ? { ...w, captionHidden: hidden } : w)));
        if (state.framing?.subtitles) {
            dispatch({ type: 'SET_CAPTION_HIDDEN', indices, hidden });
        } else if (state.framing) {
            const edited = captions.map((w, i) => (set.has(i) ? { ...w, captionHidden: hidden } : w));
            dispatch({ type: 'SET_SUBTITLES', subtitles: defaultSubtitleConfig(edited) });
        }
    }, [state.framing, captions, dispatch]);

    // Phrase edits (retype several words, phrase emoji): `update` maps the
    // current word list to the new one. Same enable-captions fallback as a
    // single-word edit.
    const handleUpdateCaptions = useCallback((update) => {
        const next = update(state.framing?.subtitles?.captions ?? captions);
        setCaptions(next);
        if (state.framing?.subtitles) {
            dispatch({ type: 'SET_CAPTION_WORDS', captions: next });
        } else if (state.framing) {
            dispatch({ type: 'SET_SUBTITLES', subtitles: defaultSubtitleConfig(next) });
        }
    }, [state.framing, captions, dispatch]);

    const handleBack = useCallback(() => {
        if (state.dirty && !window.confirm('You have unsaved changes. Leave the editor anyway?')) {
            return;
        }
        onClose();
    }, [state.dirty, onClose]);

    const showError = useCallback((message) => {
        setActionError(message);
        setTimeout(() => setActionError(null), 6000);
    }, []);

    // Rail click: collapse if it's the already-open tool, else open that tool.
    const handleToolSelect = useCallback((id) => {
        if (panelOpen && id === activeTab) {
            setPanelOpen(false);
        } else {
            setActiveTab(id);
            setPanelOpen(true);
            // Opened from the rail, Media shows its library, not the last block clicked.
            setMediaFocus(null);
        }
    }, [panelOpen, activeTab]);

    // Timeline lane click: open the right-rail panel that owns that track, and
    // for a specific media block, focus its inspector directly. A fresh object
    // each call so re-clicking the same asset still re-triggers the panel.
    const handleSelectTrackItem = useCallback((kind, id = null) => {
        const tab = { text: 'text', broll: 'media', audio: 'media', transitions: 'transitions' }[kind];
        if (!tab) return;
        if (tab === 'media') {
            setMediaFocus(id ? { track: kind === 'audio' ? 'audio' : 'overlay', id, nonce: Date.now() } : null);
        }
        setActiveTab(tab);
        setPanelOpen(true);
    }, []);

    const saveFraming = useCallback(async () => {
        const res = await fetch(getApiUrl(`/api/clips/${jobId}/${index}/framing`), {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            // editedAt marks "user has edited this clip in the editor" so card
            // preview/download/share can burn in the full EDL (untouched pipeline
            // framings never get this stamp).
            body: JSON.stringify({ ...state.framing, editedAt: new Date().toISOString() }),
        });
        if (!res.ok) {
            throw new Error(`Save failed: ${await readErrorMessage(res, `server error ${res.status}`)}`);
        }
        dispatch({ type: 'MARK_SAVED' });
    }, [jobId, index, state.framing, dispatch]);

    const handleSave = useCallback(async () => {
        track('editor_save_started', { operation_category: 'framing' });
        setSaving(true);
        try {
            await saveFraming();
            track('editor_save_completed', { result_category: 'saved' });
        } catch (e) {
            track('editor_save_failed', { failure_category: 'save' });
            captureError(e, { area: 'editor_save' });
            showError(e.message);
        } finally {
            setSaving(false);
        }
    }, [saveFraming, showError]);

    const handleExport = useCallback(async () => {
        track('editor_export_started', { operation_category: 'video' });
        setExporting(true);
        setExportProgress(0);
        try {
            // Persist the framing first so export and saved state never diverge
            if (state.dirty) await saveFraming();

            const durationInFrames = outputDurationFrames(state.framing, EDITOR_FPS);
            const { filename } = await renderClipOnServer({
                jobId,
                clipIndex: index,
                props: {
                    videoUrl: clip.video_url || '',
                    sourceVideoUrl: clip.source_url,
                    framing: state.framing,
                    durationInFrames,
                    fps: EDITOR_FPS,
                    width: state.framing.outputWidth ?? 1080,
                    height: state.framing.outputHeight ?? 1920,
                    subtitles: state.framing.subtitles ?? null,
                    hook: null,
                    effects: null,
                },
                onProgress: setExportProgress,
            });

            // Promote the rendered file to be the clip's video
            const applied = await applyRender({ jobId, clipIndex: index, filename });
            onExported?.(applied.new_video_url, applied.rendered_edited_at);
            // Deliver the export to the user's browser Downloads folder (the app
            // also keeps a copy under output/, but the export should "land" where
            // downloads go). Fetch→blob so it saves instead of navigating.
            await downloadVideo(getApiUrl(applied.new_video_url), `clip-${index + 1}.mp4`);
            track('editor_export_completed', { result_category: 'downloaded' });
        } catch (e) {
            track('editor_export_failed', { failure_category: 'export' });
            captureError(e, { area: 'editor_export' });
            showError(e.message);
        } finally {
            setExporting(false);
        }
    }, [state.dirty, state.framing, saveFraming, jobId, index, clip, onExported, showError]);

    // Keyboard shortcuts: Esc close · Space play/pause · ←/→ seek 1s ·
    // Cmd/Ctrl+Z undo · Shift+Cmd/Ctrl+Z redo · Cmd/Ctrl+S save
    useEffect(() => {
        const onKey = (e) => {
            const tag = e.target?.tagName;
            if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
            const mod = e.metaKey || e.ctrlKey;

            if (e.key === 'Escape') {
                handleBack();
            } else if (e.key === ' ' && !mod) {
                e.preventDefault();
                const p = playerRef.current;
                if (p) p.isPlaying() ? p.pause() : p.play();
            } else if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && !mod) {
                e.preventDefault();
                const p = playerRef.current;
                if (p) {
                    const delta = (e.key === 'ArrowLeft' ? -1 : 1) * EDITOR_FPS;
                    p.pause();
                    p.seekTo(Math.max(0, p.getCurrentFrame() + delta));
                }
            } else if (mod && e.key.toLowerCase() === 'z') {
                e.preventDefault();
                dispatch({ type: e.shiftKey ? 'REDO' : 'UNDO' });
            } else if (mod && e.key.toLowerCase() === 's') {
                e.preventDefault();
                handleSave();
            }
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, [handleBack, handleSave, dispatch]);

    const framing = state.framing;
    const durationInFrames = framing ? outputDurationFrames(framing, EDITOR_FPS) : 1;

    // Which spans of the ORIGINAL video are already on the timeline (original
    // seconds). The extend picker uses this to render in-timeline transcript
    // white vs. not-yet-used gray, and to preselect the nearest addable part.
    // originalOffsetSec (origVideoSec = offset + sourceStart/fps) is a
    // frame-position-INDEPENDENT constant, so it stays correct even after the
    // clip is later trimmed/split/cut and sourceStart moves.
    const usedRanges = useMemo(() => {
        if (!framing) return [];
        const clipStart = typeof clip.start === 'number' ? clip.start : null;
        const origin = framing.captionsOriginFrame ?? 0;
        const fps = framing.source.fps;
        return framing.clips
            .map((c) => {
                const s = c.originalOffsetSec != null
                    ? c.originalOffsetSec + c.sourceStart / fps
                    : clipStart != null
                      ? clipStart + (c.sourceStart - origin) / fps
                      : null;
                return s == null ? null : { start: s, end: s + (c.sourceEnd - c.sourceStart) / fps };
            })
            .filter(Boolean);
    }, [framing, clip.start]);

    // Current playhead in SOURCE frames — for inserting text/b-roll at the playhead
    const getCurrentSourceFrame = useCallback(
        () => (framing ? outputToSource(framing, playerRef.current?.getCurrentFrame() ?? 0, EDITOR_FPS) : 0),
        [framing]
    );

    // The clip currently under the playhead (output frame) — used by the per-clip
    // caption-placement controls. Falls back to the first clip.
    const getCurrentClipId = useCallback(() => {
        if (!framing) return null;
        const f = playerRef.current?.getCurrentFrame() ?? 0;
        const hit = placedClips(framing, EDITOR_FPS).find(
            (p) => f >= p.outStart && f < p.outStart + p.outDuration
        );
        return hit?.clip.id ?? framing.clips?.[0]?.id ?? null;
    }, [framing]);

    // Extend a clip: POST the section, then poll the background task (which
    // also reframes the appended frames with the pipeline's face tracking).
    // On done, grow the source, insert the analyzed clip(s) at the spot the
    // "+" was clicked, merge the new face tracks, and append the section's
    // caption words (both to the subtitle track via the reducer and to the
    // local transcript list so they show and survive a toggle).
    const handleExtendAdd = useCallback(async (startSec, endSec) => {
        const atStart = !!extendCtx?.prepend;
        const afterClipId = atStart ? null : extendCtx?.afterClipId ?? state.selectedIds[0] ?? null;
        setShowExtendModal(false);
        setExtending(true);
        try {
            const res = await fetch(getApiUrl(`/api/clips/${jobId}/${index}/extend`), {
                method: 'POST',
                // The AI provider translates the added part of a translated clip.
                headers: { ...aiHeaders(), 'Content-Type': 'application/json' },
                body: JSON.stringify({ start_sec: startSec, end_sec: endSec }),
            });
            if (!res.ok) {
                const detail = await res.json().catch(() => ({}));
                throw new Error(detail.detail || `Extend failed (${res.status}).`);
            }
            const { task_id } = await res.json();
            const deadline = Date.now() + 600000; // ~10 min (includes the reframe analysis)
            for (;;) {
                await new Promise((r) => setTimeout(r, 2000));
                if (Date.now() > deadline) throw new Error('Adding the section timed out.');
                const st = await fetch(getApiUrl(`/api/clips/${jobId}/${index}/extend/${task_id}`));
                if (!st.ok) throw new Error('Lost contact with the server.');
                const task = await st.json();
                if (task.status === 'done') {
                    const { newDurationFrames, insertStart, insertEnd, words, clips, faceTracks } = task.result;
                    const fps = state.framing?.source?.fps || EDITOR_FPS;
                    // Constant offset (origVideoSec = originalOffsetSec + sourceStart/fps),
                    // NOT an absolute origSec — a later trim/split/cut moves sourceStart,
                    // and this stays correct across that since it doesn't bake in a
                    // specific frame position.
                    const originalOffsetSec = startSec - insertStart / fps;
                    setSourceVersion(Date.now());
                    dispatch({
                        type: 'EXTEND_SOURCE',
                        newDurationFrames,
                        clips: (clips || []).map((c) => ({ ...c, originalOffsetSec })),
                        clip: {
                            sourceStart: insertStart,
                            sourceEnd: insertEnd,
                            layout: 'fill',
                            originalOffsetSec,
                        },
                        faceTracks,
                        afterClipId,
                        atStart,
                        words,
                    });
                    setCaptions((prev) => [...prev, ...(words || [])]);
                    break;
                }
                if (task.status === 'error') throw new Error(task.error || 'Adding the section failed.');
            }
        } catch (e) {
            showError(e.message);
        } finally {
            setExtending(false);
        }
    }, [jobId, index, dispatch, state.selectedIds, state.framing, extendCtx, showError]);

    const title =
        clip.video_title_for_youtube_short || `Clip ${typeof index === 'number' ? index + 1 : ''}`;

    return (
        <div className="fixed inset-0 z-[120] bg-[#0a0a0c] flex flex-col animate-[fadeIn_0.15s_ease-out] text-zinc-100">
            <EditorTopBar
                title={title}
                dirty={state.dirty}
                saving={saving}
                exporting={exporting}
                exportProgress={exportProgress}
                canUndo={state.past.length > 0}
                canRedo={state.future.length > 0}
                onUndo={() => dispatch({ type: 'UNDO' })}
                onRedo={() => dispatch({ type: 'REDO' })}
                onBack={handleBack}
                onSave={framing ? handleSave : undefined}
                onExport={framing ? handleExport : undefined}
            />

            {actionError && (
                <div className="absolute top-16 left-1/2 -translate-x-1/2 z-10 px-4 py-2.5 bg-red-500/15 border border-red-500/30 text-red-300 text-xs rounded-lg flex items-center gap-2 max-w-lg">
                    <AlertCircle size={13} className="shrink-0" /> {actionError}
                </div>
            )}

            {loadError ? (
                <div className="flex-1 flex flex-col items-center justify-center gap-3 text-muted p-8 text-center">
                    <AlertCircle size={28} className="text-red-400" />
                    <p className="text-sm max-w-md">{loadError}</p>
                </div>
            ) : !framing ? (
                <div className="flex-1 flex flex-col items-center justify-center gap-3 text-muted">
                    <Loader2 size={28} className="animate-spin" />
                    <p className="text-sm">Loading editor…</p>
                </div>
            ) : (
                <>
                    <div className="flex-1 flex min-h-0">
                        {/* Transcript column */}
                        <TranscriptPanel
                            captions={captions}
                            framing={framing}
                            playerRef={playerRef}
                            onEditWord={handleEditWord}
                            onSetCaptionHidden={handleSetCaptionHidden}
                            onUpdateCaptions={handleUpdateCaptions}
                            dispatch={dispatch}
                            clipStartSec={typeof clip.start === 'number' ? clip.start : null}
                            onOpenExtend={(ctx) => {
                                setExtendCtx(ctx || null);
                                setShowExtendModal(true);
                            }}
                            extending={extending}
                        />

                        <div className="flex-1 min-w-0 bg-[#0b0b0d] flex min-h-0">
                            <div data-editor-canvas-column data-tour="editor-canvas" className="flex-1 min-w-0 flex flex-col min-h-0">
                                <div className="h-10 shrink-0 flex items-center justify-center">
                                    <EditorCanvasControls
                                        framing={framing}
                                        selectedIds={state.selectedIds}
                                        trackerOn={trackerOn}
                                        onToggleTracker={() => setTrackerOn((v) => !v)}
                                        dispatch={dispatch}
                                        playerRef={playerRef}
                                        socialPlatform={socialPlatform}
                                        onSocialPlatform={setSocialPlatform}
                                    />
                                </div>
                                <div className="relative flex-1 min-h-0 w-full px-6 pb-3 pt-1">
                                    <div data-editor-preview-shell className="absolute inset-x-6 top-0 bottom-3 flex items-center justify-center">
                                        <EditorCanvas
                                            ref={playerRef}
                                            sourceUrl={sourceUrl}
                                            framing={framing}
                                            subtitles={framing.subtitles || null}
                                            durationInFrames={durationInFrames}
                                            trackerOn={trackerOn}
                                            captionScope={captionScope}
                                            dispatch={dispatch}
                                            socialPlatform={socialPlatform}
                                        />
                                    </div>
                                </div>
                            </div>

                            {panelOpen && (
                                <div data-editor-tool-panel className="w-[320px] shrink-0 my-2 mr-1.5 rounded-xl border border-white/[0.06] bg-[#121214] shadow-2xl shadow-black/60 flex flex-col min-h-0 overflow-hidden">
                                    <div className="flex items-center justify-between h-10 pl-3.5 pr-1.5 border-b border-white/[0.06] shrink-0">
                                        <span className="text-[12px] font-semibold text-zinc-100 tracking-tight">
                                            {(TABS.find((t) => t.id === activeTab) || {}).label}
                                        </span>
                                        <button
                                            type="button"
                                            onClick={() => setPanelOpen(false)}
                                            title="Collapse panel"
                                            aria-label="Collapse panel"
                                            className="p-1.5 rounded-lg text-zinc-500 hover:text-white hover:bg-white/5 transition-colors"
                                        >
                                            <ChevronRight size={15} />
                                        </button>
                                    </div>
                                    <div className="flex-1 overflow-y-auto custom-scrollbar">
                                        {activeTab === 'captions' && (
                                            <CaptionsPanel framing={framing} captions={captions} dispatch={dispatch} captionScope={captionScope} setCaptionScope={setCaptionScope} getCurrentClipId={getCurrentClipId} playerRef={playerRef} />
                                        )}
                                        {activeTab === 'text' && (
                                            <TextPanel framing={framing} dispatch={dispatch} getCurrentSourceFrame={getCurrentSourceFrame} />
                                        )}
                                        {activeTab === 'media' && (
                                            <MediaPanel framing={framing} dispatch={dispatch} jobId={jobId} clipIndex={index} getCurrentSourceFrame={getCurrentSourceFrame} captions={captions} playerRef={playerRef} focusAsset={mediaFocus} />
                                        )}
                                        {activeTab === 'transitions' && (
                                            <TransitionsPanel framing={framing} dispatch={dispatch} />
                                        )}
                                    </div>
                                </div>
                            )}
                        </div>

                        {/* Vertical icon-only rail (far right edge). Clicking the
                            active tool collapses the panel; any other opens it. */}
                        <EditorToolRail
                            tabs={TABS}
                            activeId={panelOpen ? activeTab : null}
                            onSelect={handleToolSelect}
                        />
                    </div>

                    <EditorTimeline
                        framing={framing}
                        playerRef={playerRef}
                        selectedIds={state.selectedIds}
                        onSelect={(id, multi) => dispatch({ type: 'SELECT', id, multi })}
                        onSelectTrackItem={handleSelectTrackItem}
                        dispatch={dispatch}
                        sourceUrl={sourceUrl}
                        canUndo={state.past.length > 0}
                        canRedo={state.future.length > 0}
                        // The timeline's far-left / far-right "+" open the same
                        // picker as the transcript's "+", anchored at the very
                        // start / very end of the short in the original video.
                        onExtend={(edge) => {
                            const clips = framing.clips;
                            if (!clips.length) return;
                            setExtendCtx(edge === 'start'
                                ? { prepend: true, sec: usedRanges[0]?.start ?? null }
                                : {
                                      afterClipId: clips[clips.length - 1].id,
                                      sec: usedRanges[usedRanges.length - 1]?.end ?? null,
                                  });
                            setShowExtendModal(true);
                        }}
                    />

                    {showExtendModal && (
                        <ExtendClipModal
                            jobId={jobId}
                            initialSec={extendCtx?.sec ?? null}
                            usedRanges={usedRanges}
                            onClose={() => setShowExtendModal(false)}
                            onAdd={handleExtendAdd}
                        />
                    )}
                </>
            )}
        </div>
    );
}
