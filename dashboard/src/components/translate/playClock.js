import { useSyncExternalStore } from 'react';

// The playhead time, kept outside React state. It changes on every video
// frame, so only the few small parts that show it subscribe; the editor and
// its list of subtitles do not re-render while playing.
export function createClock() {
  let now = 0;
  const listeners = new Set();
  return {
    get: () => now,
    set: (t) => {
      if (t === now) return;
      now = t;
      listeners.forEach((l) => l());
    },
    subscribe: (l) => { listeners.add(l); return () => listeners.delete(l); },
  };
}

export const useClockTime = (clock) => useSyncExternalStore(clock.subscribe, clock.get);

// Which subtitle is on screen at a time (-1 = none).
export const cueAt = (cues, t) => cues.findIndex((c) => t >= c.start && t < c.end);

// The one on screen now. Re-renders only when that changes.
export const useActiveCue = (clock, cues) => useSyncExternalStore(clock.subscribe, () => cueAt(cues, clock.get()));
