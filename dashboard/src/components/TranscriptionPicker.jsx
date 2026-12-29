import { useState } from 'react';
import { TRANSCRIPTION_GROUPS, findTranscriptionOption, parseTranscriptionValue, transcriptionValue } from '../lib/transcriptionModels';
import OptionPicker, { RecommendedBadge } from './OptionPicker';

// How many languages a long list shows before "Show all".
const LANGUAGE_PREVIEW = 14;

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

const GROUPS = TRANSCRIPTION_GROUPS.map((group) => ({
    ...group,
    details: group.languages && <LanguageList languages={group.languages} />,
    options: group.options.map((o) => ({ ...o, tag: o.isDefault && 'Default' })),
}));

// One row per model, grouped by family, with every supported language visible.
// `onChange` gets the new { engine, whisperModel }.
export default function TranscriptionPicker({ engine, whisperModel, hasSonioxKey, onChange }) {
    const value = transcriptionValue(engine, whisperModel);
    const { group, option } = findTranscriptionOption(value);
    return (
        <>
            <OptionPicker
                groups={GROUPS}
                value={value}
                onChange={(v) => onChange(parseTranscriptionValue(v, whisperModel))}
                label={option.label}
                help={`${option.help}${group.languages ? ` · ${group.languages.length} languages` : ''}`}
                badge={group.recommended && <RecommendedBadge />}
                ariaLabel="Transcription"
            />
            {engine === 'soniox' && !hasSonioxKey && (
                <span className="block text-[11px] text-amber-400/90 mt-2">
                    Add your Soniox API key in Settings to use this engine.
                </span>
            )}
        </>
    );
}
