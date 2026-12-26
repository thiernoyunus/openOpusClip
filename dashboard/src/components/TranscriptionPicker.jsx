import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown, Sparkles } from 'lucide-react';
import { TRANSCRIPTION_GROUPS, findTranscriptionOption, parseTranscriptionValue, transcriptionValue } from '../lib/transcriptionModels';

// How many languages a long list shows before "Show all".
const LANGUAGE_PREVIEW = 14;
const ALL_OPTIONS = TRANSCRIPTION_GROUPS.flatMap((g) => g.options);

// Floating panel position, kept on screen: opens below the button, or above
// when there isn't room. Rendered in a portal so no scroll box clips it.
function usePanelPosition(open, anchorRef) {
    const [pos, setPos] = useState(null);
    const update = useCallback(() => {
        const el = anchorRef.current;
        if (!el) return;
        const r = el.getBoundingClientRect();
        const gap = 8;
        const margin = 12;
        const below = window.innerHeight - r.bottom - gap - margin;
        const above = r.top - gap - margin;
        const openUp = below < 320 && above > below;
        const maxHeight = Math.max(200, Math.min(520, openUp ? above : below));
        const width = Math.min(Math.max(r.width, 340), window.innerWidth - margin * 2);
        const left = Math.max(margin, Math.min(r.left, window.innerWidth - width - margin));
        setPos({
            left,
            width,
            maxHeight,
            ...(openUp ? { bottom: window.innerHeight - r.top + gap } : { top: r.bottom + gap }),
        });
    }, [anchorRef]);

    useLayoutEffect(() => {
        if (!open) return undefined;
        update();
        window.addEventListener('resize', update);
        window.addEventListener('scroll', update, true);
        return () => {
            window.removeEventListener('resize', update);
            window.removeEventListener('scroll', update, true);
        };
    }, [open, update]);

    return pos;
}

function Badge({ children, tone = 'neutral' }) {
    const tones = {
        neutral: 'bg-white/[0.06] text-muted border-white/10',
        green: 'bg-viral/10 text-viral border-viral/25',
    };
    return (
        <span className={`inline-flex items-center gap-1 rounded-full border px-2 py-[1px] text-[10px] font-medium leading-4 ${tones[tone]}`}>
            {children}
        </span>
    );
}

function LanguageList({ languages }) {
    const [expanded, setExpanded] = useState(false);
    const long = languages.length > LANGUAGE_PREVIEW;
    const shown = expanded || !long ? languages : languages.slice(0, LANGUAGE_PREVIEW);
    return (
        <div className="mt-2">
            <div className="text-[10px] uppercase tracking-[0.08em] text-zinc-500 mb-1.5">
                {languages.length} languages
            </div>
            <div className="flex flex-wrap gap-1">
                {shown.map((lang) => (
                    <span key={lang} className="rounded-md bg-white/[0.04] border border-white/[0.06] px-1.5 py-[1px] text-[10.5px] text-zinc-400">
                        {lang}
                    </span>
                ))}
                {long && (
                    <button
                        type="button"
                        onClick={(e) => { e.stopPropagation(); setExpanded((v) => !v); }}
                        className="rounded-md px-1.5 py-[1px] text-[10.5px] font-medium text-fg/80 hover:text-fg underline underline-offset-2 decoration-white/20"
                    >
                        {expanded ? 'Show fewer' : `+${languages.length - LANGUAGE_PREVIEW} more`}
                    </button>
                )}
            </div>
        </div>
    );
}

// Classy replacement for the old native <select>: one row per model, grouped
// by family, with every supported language visible.
// `onChange` gets the new { engine, whisperModel }.
export default function TranscriptionPicker({ engine, whisperModel, hasSonioxKey, onChange }) {
    const value = transcriptionValue(engine, whisperModel);
    const [open, setOpen] = useState(false);
    const [active, setActive] = useState(value);
    const buttonRef = useRef(null);
    const panelRef = useRef(null);
    const pos = usePanelPosition(open, buttonRef);
    const { group: selectedGroup, option: selected } = findTranscriptionOption(value);

    // Each time the panel opens, highlight the current choice.
    const openPanel = () => {
        setActive(value);
        setOpen(true);
    };

    // Close on outside click.
    useEffect(() => {
        if (!open) return undefined;
        const onDown = (e) => {
            if (buttonRef.current?.contains(e.target) || panelRef.current?.contains(e.target)) return;
            setOpen(false);
        };
        document.addEventListener('mousedown', onDown);
        return () => document.removeEventListener('mousedown', onDown);
    }, [open]);

    // Keep the highlighted row in view while using the arrow keys.
    useEffect(() => {
        if (!open) return;
        panelRef.current
            ?.querySelector(`[data-value="${CSS.escape(active)}"]`)
            ?.scrollIntoView({ block: 'nearest' });
    }, [open, active]);

    const choose = (v) => {
        onChange(parseTranscriptionValue(v, whisperModel));
        setOpen(false);
        buttonRef.current?.focus();
    };

    const onKeyDown = (e) => {
        if (!open) {
            if (['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(e.key)) {
                e.preventDefault();
                openPanel();
            }
            return;
        }
        const i = ALL_OPTIONS.findIndex((o) => o.value === active);
        if (e.key === 'Escape') {
            e.preventDefault();
            setOpen(false);
        } else if (e.key === 'ArrowDown') {
            e.preventDefault();
            setActive(ALL_OPTIONS[Math.min(ALL_OPTIONS.length - 1, i + 1)].value);
        } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            setActive(ALL_OPTIONS[Math.max(0, i - 1)].value);
        } else if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            choose(active);
        } else if (e.key === 'Tab') {
            setOpen(false);
        }
    };

    return (
        <>
            <button
                ref={buttonRef}
                type="button"
                aria-haspopup="listbox"
                aria-expanded={open}
                onClick={() => (open ? setOpen(false) : openPanel())}
                onKeyDown={onKeyDown}
                className={`group w-full flex items-center gap-3 rounded-xl border px-4 py-2.5 text-left transition-all outline-none
                    bg-white/[0.04] hover:bg-white/[0.06]
                    ${open ? 'border-white/25 ring-1 ring-white/10' : 'border-white/10 focus-visible:border-white/25'}`}
            >
                <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-2">
                        <span className="truncate text-sm font-medium text-fg">{selected.label}</span>
                        {selectedGroup.recommended && (
                            <Badge tone="green"><Sparkles size={10} strokeWidth={2} />Recommended</Badge>
                        )}
                    </span>
                    <span className="block truncate text-[11.5px] text-muted mt-0.5">
                        {selected.help}
                        {selectedGroup.languages ? ` · ${selectedGroup.languages.length} languages` : ''}
                    </span>
                </span>
                <ChevronDown
                    size={16}
                    className={`shrink-0 text-muted transition-transform duration-200 ${open ? 'rotate-180' : ''}`}
                />
            </button>

            {open && pos && createPortal(
                <div
                    ref={panelRef}
                    role="listbox"
                    aria-activedescendant={`tp-${active}`}
                    style={{
                        position: 'fixed',
                        left: pos.left,
                        width: pos.width,
                        maxHeight: pos.maxHeight,
                        top: pos.top,
                        bottom: pos.bottom,
                    }}
                    className="z-[1000] overflow-y-auto overscroll-contain rounded-2xl border border-edge bg-surface/95 backdrop-blur-xl shadow-[0_24px_60px_-12px_rgba(0,0,0,0.75)] p-1.5"
                >
                    {TRANSCRIPTION_GROUPS.map((group, gi) => (
                        <div key={group.id} className={gi > 0 ? 'mt-1.5 pt-1.5 border-t border-white/[0.06]' : ''}>
                            <div className="px-3 pt-2.5 pb-2">
                                <div className="flex flex-wrap items-center gap-1.5">
                                    <span className="text-[13px] font-semibold text-fg mr-0.5">{group.name}</span>
                                    {group.recommended && (
                                        <Badge tone="green"><Sparkles size={10} strokeWidth={2} />Recommended</Badge>
                                    )}
                                    {group.tags.map((t) => <Badge key={t}>{t}</Badge>)}
                                </div>
                                {group.note && <p className="mt-1.5 text-[11px] text-muted">{group.note}</p>}
                                {group.languages && <LanguageList languages={group.languages} />}
                            </div>
                            <div className="space-y-0.5">
                                {group.options.map((opt) => {
                                    const isSelected = opt.value === value;
                                    const isActive = opt.value === active;
                                    return (
                                        <div
                                            key={opt.value}
                                            id={`tp-${opt.value}`}
                                            data-value={opt.value}
                                            role="option"
                                            aria-selected={isSelected}
                                            onMouseEnter={() => setActive(opt.value)}
                                            onClick={() => choose(opt.value)}
                                            className={`flex items-center gap-3 rounded-xl px-3 py-2 cursor-pointer transition-colors
                                                ${isActive ? 'bg-white/[0.07]' : ''}`}
                                        >
                                            <span className="min-w-0 flex-1">
                                                <span className="flex items-center gap-2">
                                                    <span className={`text-[13px] ${isSelected ? 'text-fg font-medium' : 'text-zinc-200'}`}>
                                                        {opt.label}
                                                    </span>
                                                    {opt.isDefault && <Badge>Default</Badge>}
                                                </span>
                                                <span className="block text-[11.5px] text-muted mt-0.5">{opt.help}</span>
                                            </span>
                                            <Check
                                                size={15}
                                                strokeWidth={2.25}
                                                className={`shrink-0 ${isSelected ? 'text-fg' : 'text-transparent'}`}
                                            />
                                        </div>
                                    );
                                })}
                            </div>
                        </div>
                    ))}
                </div>,
                document.body,
            )}

            {engine === 'soniox' && !hasSonioxKey && (
                <span className="block text-[11px] text-amber-400/90 mt-2">
                    Add your Soniox API key in Settings to use this engine.
                </span>
            )}
        </>
    );
}
