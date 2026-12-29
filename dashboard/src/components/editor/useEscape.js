import { useEffect } from 'react';

/**
 * Call onEscape when Escape is pressed. Listens in the capture phase and stops
 * the event there, because the editor's own window listener closes the whole
 * editor on Escape.
 */
export default function useEscape(onEscape, active = true) {
    useEffect(() => {
        if (!active) return undefined;
        const onKey = (e) => {
            if (e.key !== 'Escape') return;
            e.stopPropagation();
            onEscape();
        };
        window.addEventListener('keydown', onKey, true);
        return () => window.removeEventListener('keydown', onKey, true);
    }, [onEscape, active]);
}
