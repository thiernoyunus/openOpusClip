import { useEffect, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { loadQuickChoices, quickChoices } from '../lib/aiModels';
import { AI_SETTINGS_EVENT, chooseModel } from '../lib/aiSettings';

const SETTINGS = '__settings__';

// "AI: Gemini 3.6 Flash ▾": one quiet line to switch the AI model without going
// to Settings. It changes the same choice as Settings, for the whole app.
// `boxed` makes it look like a button, for beside Try again.
export default function AiModelPicker({ onGoToSettings, boxed = false, className = '' }) {
  const [, refresh] = useState(0);
  useEffect(() => {
    let mounted = true;
    const update = () => { if (mounted) refresh((v) => v + 1); };
    loadQuickChoices(update);
    window.addEventListener(AI_SETTINGS_EVENT, update);
    return () => {
      mounted = false;
      window.removeEventListener(AI_SETTINGS_EVENT, update);
    };
  }, []);

  const providers = quickChoices();
  if (!providers.length) return null; // nothing connected: the page asks for a key
  const used = providers.find((p) => p.selected);
  const label = used?.models.find((m) => m.id === used.selected).label;

  const choose = (e) => {
    if (e.target.value === SETTINGS) onGoToSettings();
    else chooseModel(...JSON.parse(e.target.value));
  };

  return (
    <div className={`relative w-fit max-w-full flex items-center gap-1 focus-within:ring-1 focus-within:ring-white/25 transition-colors ${boxed ? 'rounded-lg border border-edge px-3 py-2 text-sm text-fg hover:bg-white/5' : 'rounded px-1.5 py-0.5 text-xs text-muted hover:text-fg focus-within:text-fg'} ${className}`}>
      <span className="truncate">AI: {label || 'choose a model'}</span>
      <ChevronDown size={13} className="shrink-0" />
      {/* The real menu lies invisibly over the text, so the line can stay small. */}
      <select
        aria-label="AI model"
        value={used ? JSON.stringify([used.id, used.selected]) : ''}
        onChange={choose}
        className="absolute inset-0 w-full opacity-0 cursor-pointer bg-surface text-fg"
      >
        {!used && <option value="" disabled>Choose a model</option>}
        {providers.map((p) => (
          <optgroup key={p.id} label={p.label}>
            {p.models.map((m) => (
              <option key={m.id} value={JSON.stringify([p.id, m.id])}>
                {m.recommended ? '★ ' : ''}{m.label}{m.free ? ' · Free' : ''}
              </option>
            ))}
          </optgroup>
        ))}
        {onGoToSettings && <option value={SETTINGS}>Add another AI in Settings…</option>}
      </select>
    </div>
  );
}
