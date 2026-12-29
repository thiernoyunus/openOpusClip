import { KeyRound } from 'lucide-react';

export default function AiKeyBanner({ children, onGoToSettings }) {
  return (
    <div className="mb-6 p-3 bg-amber-500/10 border border-amber-500/30 rounded-xl flex items-center justify-between gap-4">
      <div className="flex items-center gap-3 text-sm text-amber-200">
        <KeyRound size={16} className="shrink-0 text-amber-400" />
        <span>
          <span className="font-semibold">AI key required.</span>{' '}
          <span className="text-amber-200/80">{children}</span>
        </span>
      </div>
      <button
        type="button"
        onClick={onGoToSettings}
        className="shrink-0 text-xs font-medium px-3 py-1.5 rounded-lg bg-amber-500 hover:bg-amber-400 text-black transition-colors"
      >
        Settings
      </button>
    </div>
  );
}
