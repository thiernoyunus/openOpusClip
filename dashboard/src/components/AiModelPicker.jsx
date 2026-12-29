import { useEffect, useState } from 'react';
import { loadQuickChoices, quickChoices } from '../lib/aiModels';
import { AI_SETTINGS_EVENT, chooseModel } from '../lib/aiSettings';
import OptionPicker from './OptionPicker';

const SETTINGS = '__settings__';

// The "AI model" option of the tool pages: switch the AI without going to
// Settings. It changes the same choice as Settings, for the whole app.
// `compact` is only the button, for beside Try again.
export default function AiModelPicker({ onGoToSettings, compact = false }) {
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

  const groups = providers.map((p) => ({
    id: p.id,
    name: p.label,
    options: p.models.map((m) => ({ value: JSON.stringify([p.id, m.id]), label: m.label, tag: m.free && 'Free' })),
  }));
  if (onGoToSettings) {
    groups.push({ id: SETTINGS, options: [{ value: SETTINGS, label: 'Add another AI in Settings…' }] });
  }

  const picker = (
    <OptionPicker
      groups={groups}
      value={used ? JSON.stringify([used.id, used.selected]) : ''}
      onChange={(v) => (v === SETTINGS ? onGoToSettings() : v && chooseModel(...JSON.parse(v)))}
      label={label || 'Choose a model'}
      help={used?.label}
      compact={compact}
      ariaLabel="AI model"
    />
  );
  if (compact) return picker;
  return (
    <div className="mt-5">
      <span className="block text-xs font-medium text-zinc-400 mb-2">AI model</span>
      {picker}
    </div>
  );
}
