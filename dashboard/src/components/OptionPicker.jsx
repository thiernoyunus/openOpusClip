import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown, Sparkles } from 'lucide-react';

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

export function RecommendedBadge() {
    return <Badge tone="green"><Sparkles size={10} strokeWidth={2} />Recommended</Badge>;
}

// Classy replacement for the native <select>: a button with the current choice
// (`label`, `help`, `badge`) and a panel with one row per option.
// `groups`: [{ id, name, recommended, tags, note, details, options: [{ value, label, help, tag }] }].
// `compact` is a one-line button, for beside other buttons.
export default function OptionPicker({ groups, value, onChange, label, help, badge, compact = false, ariaLabel }) {
    const options = groups.flatMap((g) => g.options);
    const listId = useId();
    const rowId = (v) => `${listId}-${options.findIndex((o) => o.value === v)}`;
    const [open, setOpen] = useState(false);
    const [active, setActive] = useState(value);
    const buttonRef = useRef(null);
    const panelRef = useRef(null);
    const pos = usePanelPosition(open, buttonRef);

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
        onChange(v);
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
        const i = options.findIndex((o) => o.value === active);
        if (e.key === 'Escape') {
            e.preventDefault();
            setOpen(false);
        } else if (e.key === 'ArrowDown') {
            e.preventDefault();
            setActive(options[Math.min(options.length - 1, i + 1)].value);
        } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            setActive(options[Math.max(0, i - 1)].value);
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
                aria-label={ariaLabel && `${ariaLabel}: ${label}`}
                aria-haspopup="listbox"
                aria-expanded={open}
                onClick={() => (open ? setOpen(false) : openPanel())}
                onKeyDown={onKeyDown}
                className={`flex items-center rounded-xl border text-left transition-all outline-none
                    ${compact ? 'max-w-full gap-2 px-3 py-2' : 'w-full gap-3 px-4 py-2.5'}
                    bg-white/[0.04] hover:bg-white/[0.06]
                    ${open ? 'border-white/25 ring-1 ring-white/10' : 'border-white/10 focus-visible:border-white/25'}`}
            >
                <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-2">
                        <span className="truncate text-sm font-medium text-fg">{label}</span>
                        {badge}
                    </span>
                    {!compact && help && <span className="block truncate text-[11.5px] text-muted mt-0.5">{help}</span>}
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
                    aria-label={ariaLabel}
                    aria-activedescendant={rowId(active)}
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
                    {groups.map((group, gi) => (
                        <div key={group.id} className={gi > 0 ? 'mt-1.5 pt-1.5 border-t border-white/[0.06]' : ''}>
                            {group.name && <div className="px-3 pt-2.5 pb-2">
                                <div className="flex flex-wrap items-center gap-1.5">
                                    <span className="text-[13px] font-semibold text-fg mr-0.5">{group.name}</span>
                                    {group.recommended && <RecommendedBadge />}
                                    {group.tags?.map((t) => <Badge key={t}>{t}</Badge>)}
                                </div>
                                {group.note && <p className="mt-1.5 text-[11px] text-muted">{group.note}</p>}
                                {group.details}
                            </div>}
                            <div className="space-y-0.5">
                                {group.options.map((opt) => {
                                    const isSelected = opt.value === value;
                                    const isActive = opt.value === active;
                                    return (
                                        <div
                                            key={opt.value}
                                            id={rowId(opt.value)}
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
                                                    {opt.tag && <Badge>{opt.tag}</Badge>}
                                                </span>
                                                {opt.help && <span className="block text-[11.5px] text-muted mt-0.5">{opt.help}</span>}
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
        </>
    );
}
