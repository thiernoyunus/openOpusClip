import { useState, useEffect, useRef } from 'react';
import { Youtube, Upload, FileVideo, X, Scissors, Captions, ChevronLeft, ChevronRight, Ban, Languages } from 'lucide-react';
import { getApiUrl } from '../config';
import { CAPTION_TEMPLATES } from '@remotion-src/lib/captionTemplates';
import { useTourActive } from '../lib/useTourActive.js';
import { saveDefaultCaptionStyle, loadDefaultCaptionStyle } from './editor/useEditorState';
import CaptionPreview from './editor/CaptionPreview';
import { DEFAULT_ENGINE, transcriptionValue, parseTranscriptionValue } from '../lib/transcriptionModels';
import TranscriptionPicker from './TranscriptionPicker';
import { TARGET_LANGUAGES } from '../lib/translateLanguages';

// Opus-style clip-length buckets. `auto` sends nothing → backend keeps its
// default 15–60s range and lets Gemini decide.
const CLIP_LENGTHS = [
    { value: 'auto', label: 'Auto (AI decides)', min: null, max: null },
    { value: 'lt30', label: 'Under 30s', min: 10, max: 30 },
    { value: '30-59', label: '30 – 59s', min: 30, max: 59 },
    { value: '60-89', label: '60 – 89s', min: 60, max: 89 },
    { value: '90-180', label: '90s – 3m', min: 90, max: 180 },
    { value: '180-300', label: '3 – 5m', min: 180, max: 300 },
    { value: '300-600', label: '5 – 10m', min: 300, max: 600 },
];

// One caption-style tile: a framed preview cell above a label. The preview
// (children) is centered in a fixed-height stage so every template lines up
// regardless of its own font size, and clips if it overflows.
function CaptionCell({ selected, label, onClick, children }) {
    return (
        <button
            type="button"
            onClick={onClick}
            title={label}
            aria-pressed={selected}
            className={`snap-start w-[104px] flex flex-col gap-1.5 rounded-xl p-1.5 border transition-colors ${
                selected
                    ? 'bg-viral/15 border-viral/60 ring-1 ring-viral/40'
                    : 'border-edge bg-surface2/40 hover:bg-white/5 hover:border-white/15'
            }`}
        >
            <span className="flex items-center justify-center h-16 w-full rounded-lg bg-black/40 overflow-hidden">
                {children}
            </span>
            <span className={`block text-[10px] font-medium truncate max-w-full text-center ${selected ? 'text-fg' : 'text-muted'}`}>
                {label}
            </span>
        </button>
    );
}

function ClipTab({ active, onClick, icon: Icon, label, ...rest }) {
    return (
        <button
            type="button"
            onClick={onClick}
            {...rest}
            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs transition-colors ${
                active ? 'bg-white/10 text-fg' : 'text-muted hover:text-fg'
            }`}
        >
            <Icon size={14} />
            {label}
        </button>
    );
}

const ASPECT_RATIOS = [
    { value: '9:16', label: '9:16 · Reels / Shorts / TikTok' },
    { value: '1:1', label: '1:1 · Square' },
    { value: '4:5', label: '4:5 · Portrait' },
    { value: '16:9', label: '16:9 · Landscape' },
];

// Quick-tool modes turn this card into a focused, single-purpose flow (no AI
// clipping). Copy is plain-language on purpose — the product's user is not an
// engineer.
const TOOL_META = {
    captions: {
        title: 'AI Captions',
        desc: 'Add styled captions to a video you already have, then fine-tune in the editor.',
        cta: 'Add captions',
    },
    editor: {
        title: 'Video Editor',
        desc: 'Open your video in the editor, no AI clipping.',
        cta: 'Open in editor',
    },
};

function fmtTime(s) {
    if (!Number.isFinite(s)) return '0:00';
    const sec = Math.max(0, Math.round(s));
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const ss = String(sec % 60).padStart(2, '0');
    return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

export default function MediaInput({ onProcess, isProcessing, hasSonioxKey = false, tool = null, onExitTool }) {
    const inTool = tool === 'captions' || tool === 'editor';
    const toolMeta = inTool ? TOOL_META[tool] : null;
    const [youtubeUrlEnabled, setYoutubeUrlEnabled] = useState(true);
    const [mode, setMode] = useState('url'); // 'url' | 'file'
    const [url, setUrl] = useState('');
    const [files, setFiles] = useState([]);
    const [submitting, setSubmitting] = useState(false);
    const [whisperModel, setWhisperModel] = useState('base');
    // 'cohere-nano' (default) | 'cohere' | 'whisper' = built-in (free, local) | 'soniox' = cloud API
    const [transcriptionEngine, setTranscriptionEngine] = useState(DEFAULT_ENGINE);

    // Clip controls
    const [clipMode, setClipMode] = useState('ai'); // 'ai' | 'none'
    const [aspectRatio, setAspectRatio] = useState('9:16');
    const [clipLength, setClipLength] = useState('auto');
    const [momentPrompt, setMomentPrompt] = useState('');
    // Translate the clips' captions (moments are still picked from the
    // original speech; only the captions change language).
    const [translateClips, setTranslateClips] = useState(false);
    const [targetLanguage, setTargetLanguage] = useState('English');
    const [captionTemplate, setCaptionTemplate] = useState(() => {
        const d = loadDefaultCaptionStyle();
        return d?.enabled === true ? (d.style?.template ?? 'none') : 'none';
    });
    const captionStripRef = useRef(null);
    const scrollCaptions = (dir) => {
        const el = captionStripRef.current;
        if (el) el.scrollBy({ left: dir * el.clientWidth * 0.85, behavior: 'smooth' });
    };

    // Trim (Don't-clip mode, single file only — we can read its duration locally).
    // durMeta is tagged with the file it was measured for, so we derive `duration`
    // instead of resetting state synchronously when the file changes.
    const [durMeta, setDurMeta] = useState(null); // { file, duration }
    const [trimStart, setTrimStart] = useState(0);
    const [trimEnd, setTrimEnd] = useState(0);
    // Reactive: re-render this component when a tour starts/stops so the
    // option controls mount for the first-run dashboard tour.
    const tourActive = useTourActive();

    useEffect(() => {
        fetch(getApiUrl('/api/config'))
            .then((r) => r.ok ? r.json() : null)
            .then((cfg) => {
                if (cfg && cfg.youtubeUrlEnabled === false) {
                    setYoutubeUrlEnabled(false);
                    setMode('file');
                }
            })
            .catch(() => {});
    }, []);

    // Read duration of a single uploaded file so the trim slider has bounds.
    const singleFile = mode === 'file' && files.length === 1 ? files[0] : null;
    const duration = durMeta && durMeta.file === singleFile ? durMeta.duration : null;
    useEffect(() => {
        if (!singleFile) return;
        const objUrl = URL.createObjectURL(singleFile);
        const v = document.createElement('video');
        v.preload = 'metadata';
        v.onloadedmetadata = () => {
            const d = v.duration;
            if (Number.isFinite(d) && d > 0) {
                setDurMeta({ file: singleFile, duration: d });
                setTrimStart(0);
                setTrimEnd(d);
            }
            URL.revokeObjectURL(objUrl);
        };
        v.onerror = () => URL.revokeObjectURL(objUrl);
        v.src = objUrl;
        return () => URL.revokeObjectURL(objUrl);
    }, [singleFile]);

    const pickCaption = (tpl) => {
        if (!tpl) {
            // "No caption": keep the style but record intent so clips don't auto-caption.
            setCaptionTemplate('none');
            const cur = loadDefaultCaptionStyle();
            saveDefaultCaptionStyle(cur?.position || 'bottom', cur?.style || {}, false);
            return;
        }
        setCaptionTemplate(tpl.id);
        // Persist as the user's default caption style AND opt new clips into
        // captions; the editor seeds + auto-enables from this same key.
        saveDefaultCaptionStyle('bottom', { ...tpl.defaultStyle, template: tpl.id }, true);
    };

    // Progressive disclosure: options only appear once there's something to
    // process. State is preserved when input is removed (we only hide the UI).
    // The tour opens the options before any link/file exists so newcomers can
    // see what the controls do without running a job first.
    const hasInput = tourActive || (mode === 'url' ? url.trim().length > 0 : files.length > 0);

    // In the Captions tool a caption style is the whole point, so block submit
    // until one is chosen.
    const captionsBlocked = tool === 'captions' && captionTemplate === 'none';

    const buildClipSettings = () => {
        // Quick-tool modes always process the full video with no viral
        // detection — everything lands in the editor with one clip.
        if (inTool) {
            return {
                clipMode: 'none',
                skipAnalysis: true,
                aspectRatio,
                captionTemplate: captionTemplate === 'none' ? null : captionTemplate,
            };
        }
        const length = CLIP_LENGTHS.find((c) => c.value === clipLength) ?? CLIP_LENGTHS[0];
        const settings = {
            clipMode,
            aspectRatio,
            captionTemplate: captionTemplate === 'none' ? null : captionTemplate,
        };
        if (translateClips) {
            settings.translateClips = true;
            settings.targetLanguage = targetLanguage;
        }
        if (clipMode === 'ai') {
            if (length.min != null) settings.minClipLength = length.min;
            if (length.max != null) settings.maxClipLength = length.max;
            if (momentPrompt.trim()) settings.momentPrompt = momentPrompt.trim();
        } else {
            settings.skipAnalysis = true;
            // Trim only applies to a single uploaded file with a known duration.
            if (singleFile && duration && (trimStart > 0 || trimEnd < duration)) {
                settings.trimStart = Math.round(trimStart);
                settings.trimEnd = Math.round(trimEnd);
            }
        }
        return settings;
    };

    // Soniox is bring-your-own key: don't let a submission go out without one
    // (the backend would reject it and the files would already be cleared).
    const sonioxBlocked = transcriptionEngine === 'soniox' && !hasSonioxKey;

    const handleSubmit = async (e) => {
        e.preventDefault();
        if (sonioxBlocked || captionsBlocked || submitting) return;
        const clip = buildClipSettings();
        if (mode === 'url' && url) {
            onProcess({ type: 'url', payload: url, acknowledged: true, whisperModel, transcriptionEngine, tool, ...clip });
        } else if (mode === 'file' && files.length > 0) {
            // Hold a submitting guard while we await: files stay in state until
            // the job is accepted (so a failed submit keeps the selection), but
            // the button is disabled so a double-click can't re-upload them.
            setSubmitting(true);
            try {
                const ok = await onProcess({ type: 'files', payload: files, acknowledged: true, whisperModel, transcriptionEngine, tool, ...clip });
                if (ok !== false) setFiles([]);
            } finally {
                setSubmitting(false);
            }
        }
    };

    const handleDrop = (e) => {
        e.preventDefault();
        if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
            setFiles(Array.from(e.dataTransfer.files).filter((f) => f.type.startsWith('video/')));
            setMode('file');
        }
    };

    const removeFile = (fileToRemove) => {
        setFiles((current) => current.filter((f) => f !== fileToRemove));
    };

    return (
        <div className="bg-surface border border-edge rounded-xl p-5 animate-[fadeIn_0.6s_ease-out]">
            {inTool && (
                <div className="flex items-start justify-between gap-3 mb-4">
                    <div>
                        <h3 className="text-sm font-semibold text-fg">{toolMeta.title}</h3>
                        <p className="text-xs text-muted mt-0.5">{toolMeta.desc}</p>
                    </div>
                    <button
                        type="button"
                        onClick={onExitTool}
                        aria-label="Exit tool"
                        className="p-1.5 rounded-full text-muted hover:text-fg hover:bg-white/5 transition-colors shrink-0"
                    >
                        <X size={16} />
                    </button>
                </div>
            )}
            <div className="flex gap-5 mb-5 border-b border-edge pb-3 text-sm">
                {youtubeUrlEnabled && (
                    <button
                        onClick={() => setMode('url')}
                        className={`flex items-center gap-2 pb-2 transition-all ${mode === 'url'
                            ? 'text-fg border-b-2 border-fg -mb-[14px]'
                            : 'text-muted hover:text-fg'
                            }`}
                    >
                        <Youtube size={17} />
                        YouTube URL
                    </button>
                )}
                <button
                    onClick={() => setMode('file')}
                    className={`flex items-center gap-2 pb-2 transition-all ${mode === 'file'
                        ? 'text-fg border-b-2 border-fg -mb-[14px]'
                        : 'text-muted hover:text-fg'
                        }`}
                >
                    <Upload size={17} />
                    Upload File
                </button>
            </div>

            <form onSubmit={handleSubmit}>
                {mode === 'url' ? (
                    <div className="space-y-4">
                        <input
                            type="url"
                            value={url}
                            onChange={(e) => setUrl(e.target.value)}
                            placeholder="https://www.youtube.com/watch?v=..."
                            className="input-field"
                            required
                        />
                    </div>
                ) : (
                    <div
                        className={`border-2 border-dashed rounded-xl p-8 text-center transition-all ${files.length > 0 ? 'border-primary/50 bg-primary/5' : 'border-zinc-700 hover:border-zinc-500 bg-white/5'
                            }`}
                        onDragOver={(e) => e.preventDefault()}
                        onDrop={handleDrop}
                    >
                        {files.length > 0 ? (
                            <div className="space-y-3 text-white">
                                <div className="flex items-center justify-center gap-2 text-sm text-primary">
                                    <FileVideo size={18} />
                                    <span className="font-medium">{files.length} video{files.length === 1 ? '' : 's'} ready</span>
                                </div>
                                <div className="max-h-36 overflow-y-auto custom-scrollbar space-y-2">
                                    {files.map((selectedFile) => (
                                        <div key={`${selectedFile.name}-${selectedFile.size}-${selectedFile.lastModified}`} className="flex items-center gap-3 bg-black/30 border border-white/10 rounded-lg px-3 py-2 text-left">
                                            <FileVideo size={16} className="text-primary shrink-0" />
                                            <span className="ph-mask font-medium text-sm truncate flex-1">{selectedFile.name}</span>
                                            <span className="text-xs text-zinc-500 shrink-0">{(selectedFile.size / 1024 / 1024).toFixed(1)} MB</span>
                                            <button
                                                type="button"
                                                onClick={() => removeFile(selectedFile)}
                                                className="p-1 hover:bg-white/10 rounded-full shrink-0"
                                                aria-label="Remove selected video"
                                            >
                                                <X size={16} />
                                            </button>
                                        </div>
                                    ))}
                                </div>
                                <label className="inline-flex cursor-pointer text-xs text-zinc-400 hover:text-white">
                                    <input
                                        type="file"
                                        accept="video/*"
                                        multiple
                                        onChange={(e) => setFiles(Array.from(e.target.files || []))}
                                        className="hidden"
                                    />
                                    Add different videos
                                </label>
                            </div>
                        ) : (
                            <label className="cursor-pointer block">
                                <input
                                    type="file"
                                    accept="video/*"
                                    multiple
                                    onChange={(e) => setFiles(Array.from(e.target.files || []))}
                                    className="hidden"
                                />
                                <Upload className="mx-auto mb-3 text-zinc-500" size={24} />
                                <p className="text-zinc-400">Click to upload videos or drag and drop</p>
                                <p className="text-xs text-zinc-600 mt-1">Select multiple MP4 or MOV files</p>
                            </label>
                        )}
                    </div>
                )}

                {/* Options appear once there's a video to work with (state is
                    preserved when input is removed — we only hide the UI). */}
                {hasInput && (
                <div data-tour="media-options" className="animate-[optionsReveal_0.28s_ease-out]">
                {/* Clip mode */}
                <div className="mt-5 bg-black/20 border border-edge rounded-xl p-4">
                    {!inTool && (
                        <div className="flex gap-1 mb-4 p-1 bg-black/30 rounded-lg w-fit">
                            <ClipTab data-tour="option-ai-clipping" active={clipMode === 'ai'} onClick={() => setClipMode('ai')} icon={Scissors} label="AI clipping" />
                            <ClipTab data-tour="option-dont-clip" active={clipMode === 'none'} onClick={() => setClipMode('none')} icon={Captions} label="Don't clip" />
                        </div>
                    )}

                    <label data-tour="option-aspect-ratio" className={inTool ? 'block' : 'block mb-4'}>
                        <span className="block text-xs font-medium text-zinc-400 mb-2">Aspect ratio</span>
                        <select
                            value={aspectRatio}
                            onChange={(e) => setAspectRatio(e.target.value)}
                            className="input-field cursor-pointer"
                        >
                            {ASPECT_RATIOS.map((a) => (
                                <option key={a.value} value={a.value}>{a.label}</option>
                            ))}
                        </select>
                    </label>

                    {!inTool && (clipMode === 'ai' ? (
                        <div className="space-y-4">
                            <label data-tour="option-clip-length" className="block">
                                <span className="block text-xs font-medium text-zinc-400 mb-2">Clip length</span>
                                <select
                                    value={clipLength}
                                    onChange={(e) => setClipLength(e.target.value)}
                                    className="input-field cursor-pointer"
                                >
                                    {CLIP_LENGTHS.map((c) => (
                                        <option key={c.value} value={c.value}>{c.label}</option>
                                    ))}
                                </select>
                            </label>
                            <label data-tour="option-moments" className="block">
                                <span className="block text-xs font-medium text-zinc-400 mb-2">Include specific moments <span className="text-zinc-600">(optional)</span></span>
                                <textarea
                                    value={momentPrompt}
                                    onChange={(e) => setMomentPrompt(e.target.value)}
                                    rows={2}
                                    placeholder="e.g. find moments where we talk about pricing, or the funniest reactions"
                                    className="input-field resize-none"
                                />
                            </label>
                        </div>
                    ) : (
                        <div className="space-y-3">
                            <p className="text-xs text-zinc-400">We keep the full video (no viral detection) and just reframe + caption it.</p>
                            {singleFile && duration ? (
                                <div className="space-y-3">
                                    <div className="flex items-center justify-between text-xs text-zinc-300 tabular-nums">
                                        <span>Trim: {fmtTime(trimStart)}</span>
                                        <span>{fmtTime(trimEnd)}</span>
                                    </div>
                                    <label className="block">
                                        <span className="block text-[11px] text-zinc-500 mb-1">Start</span>
                                        <input
                                            type="range" min={0} max={duration} step={1} value={trimStart}
                                            onChange={(e) => setTrimStart(Math.min(Number(e.target.value), trimEnd - 1))}
                                            className="w-full accent-primary cursor-pointer"
                                        />
                                    </label>
                                    <label className="block">
                                        <span className="block text-[11px] text-zinc-500 mb-1">End</span>
                                        <input
                                            type="range" min={0} max={duration} step={1} value={trimEnd}
                                            onChange={(e) => setTrimEnd(Math.max(Number(e.target.value), trimStart + 1))}
                                            className="w-full accent-primary cursor-pointer"
                                        />
                                    </label>
                                </div>
                            ) : (
                                <p className="text-[11px] text-zinc-600">
                                    {mode === 'file' && files.length > 1
                                        ? 'Trimming applies to single uploads — each video is processed in full.'
                                        : 'Upload a single file to trim a specific time range. URLs are processed in full.'}
                                </p>
                            )}
                        </div>
                    ))}

                    {!inTool && (
                        <div data-tour="option-translate" className="mt-4 pt-4 border-t border-edge">
                            <label className="flex items-center gap-2 cursor-pointer w-fit">
                                <input
                                    type="checkbox"
                                    checked={translateClips}
                                    onChange={(e) => setTranslateClips(e.target.checked)}
                                    className="accent-primary w-4 h-4 cursor-pointer"
                                />
                                <Languages size={14} className="text-zinc-400" />
                                <span className="text-xs font-medium text-zinc-300">Translate captions</span>
                            </label>
                            {translateClips && (
                                <div className="mt-3 space-y-2">
                                    <label className="block">
                                        <span className="block text-xs font-medium text-zinc-400 mb-2">Translate into</span>
                                        <select
                                            value={targetLanguage}
                                            onChange={(e) => setTargetLanguage(e.target.value)}
                                            className="input-field cursor-pointer"
                                        >
                                            {TARGET_LANGUAGES.map((l) => (
                                                <option key={l} value={l}>{l}</option>
                                            ))}
                                        </select>
                                    </label>
                                    <p className="text-[11px] text-zinc-500">
                                        The best moments are picked from the original speech, then each clip gets {targetLanguage} subtitles, one line of the translation at a time. The voice stays in the original language. Uses the AI provider from Settings.
                                    </p>
                                </div>
                            )}
                        </div>
                    )}
                </div>

                {/* Caption preset strip — two-row grid, paged horizontally.
                    Hidden in the Editor tool (no captions there). */}
                {(!inTool || tool === 'captions') && (
                <div className="mt-4">
                    <div className="flex items-center justify-between mb-2.5">
                        <span className="text-xs font-medium text-zinc-400">
                            Caption style <span className="text-zinc-600">(shown on your clips — fine-tune in the editor)</span>
                        </span>
                        <div className="flex items-center gap-1.5">
                            <button
                                type="button"
                                onClick={() => scrollCaptions(-1)}
                                aria-label="Previous caption styles"
                                className="w-7 h-7 rounded-full border border-edge bg-surface2/60 text-muted flex items-center justify-center hover:text-fg hover:bg-white/5 transition-colors"
                            >
                                <ChevronLeft size={15} />
                            </button>
                            <button
                                type="button"
                                onClick={() => scrollCaptions(1)}
                                aria-label="More caption styles"
                                className="w-7 h-7 rounded-full border border-edge bg-surface2/60 text-muted flex items-center justify-center hover:text-fg hover:bg-white/5 transition-colors"
                            >
                                <ChevronRight size={15} />
                            </button>
                        </div>
                    </div>
                    <div
                        ref={captionStripRef}
                        data-tour="caption-style"
                        className="grid grid-rows-2 grid-flow-col auto-cols-max gap-2.5 overflow-x-auto custom-scrollbar pb-2 snap-x"
                    >
                        {/* Captions tool exists to add captions — hide "No caption" there. */}
                        {tool !== 'captions' && (
                            <CaptionCell
                                selected={captionTemplate === 'none'}
                                label="No caption"
                                onClick={() => pickCaption(null)}
                            >
                                <Ban size={20} className="text-muted" strokeWidth={1.75} />
                            </CaptionCell>
                        )}
                        {CAPTION_TEMPLATES.map((tpl) => (
                            <CaptionCell
                                key={tpl.id}
                                selected={captionTemplate === tpl.id}
                                label={tpl.label}
                                onClick={() => pickCaption(tpl)}
                            >
                                <CaptionPreview templateId={tpl.id} animate={captionTemplate === tpl.id} />
                            </CaptionCell>
                        ))}
                    </div>
                    {captionsBlocked && (
                        <p className="text-[11px] text-amber-400/90 mt-1.5">Pick a caption style to continue.</p>
                    )}
                </div>
                )}

                {/* Transcription powers captions AND the editor's transcript,
                    so the model picker stays visible in quick-tool modes too. */}
                <div data-tour="transcription-engine" className="block mt-5">
                    <span className="block text-xs font-medium text-zinc-400 mb-2">Transcription</span>
                    <TranscriptionPicker
                        value={transcriptionValue(transcriptionEngine, whisperModel)}
                        onChange={(v) => {
                            const next = parseTranscriptionValue(v, whisperModel);
                            setTranscriptionEngine(next.engine);
                            setWhisperModel(next.whisperModel);
                        }}
                    />
                    {transcriptionEngine === 'soniox' && !hasSonioxKey && (
                        <span className="block text-[11px] text-amber-400/90 mt-2">
                            Add your Soniox API key in Settings to use this engine.
                        </span>
                    )}
                </div>

                </div>
                )}

                <button
                    type="submit"
                    data-tour="media-submit"
                    disabled={sonioxBlocked || captionsBlocked || submitting || (mode === 'url' && !url) || (mode === 'file' && files.length === 0)}
                    className="w-full mt-4 py-3 rounded-lg bg-fg text-[#18181b] font-medium text-sm hover:bg-white active:scale-[0.99] transition-all disabled:opacity-40 disabled:cursor-not-allowed flex items-center justify-center gap-2"
                >
                    {isProcessing ? (
                        <>
                            Add to processing queue
                        </>
                    ) : inTool ? (
                        <>{toolMeta.cta}</>
                    ) : (
                        <>
                            {mode === 'file' && files.length > 1 ? `Generate clips for ${files.length} videos` : clipMode === 'none' ? 'Process video' : 'Generate clips'}
                        </>
                    )}
                </button>
            </form>
        </div>
    );
}
