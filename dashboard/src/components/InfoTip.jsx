import { Info } from 'lucide-react';
import Tip from './translate/Tip';

// A small (i) beside a field's name that explains it on hover, focus or tap.
export default function InfoTip({ label, text }) {
  return (
    <Tip text={text}>
      <button type="button" aria-label={`${label} ${text}`} className="p-1 rounded-full text-zinc-500 hover:text-fg transition-colors">
        <Info size={13} />
      </button>
    </Tip>
  );
}
