import { useState } from 'react';

/**
 * A project card's cover. While the job runs, the picture starts grey and dim
 * and the full-colour version sweeps in from the left as the job moves along
 * (`progress` 0..1), with a thin bright line on the edge. Done: just the cover.
 * `children` are drawn on top (status pill, Failed / Expired labels).
 */
export default function ProjectThumb({ cover, processing = false, progress = 0, fallback = null, children }) {
  const [broken, setBroken] = useState(false);
  const showImage = cover && !broken;
  const pct = Math.round(Math.max(0, Math.min(1, progress)) * 1000) / 10;
  const sweep = { transition: 'clip-path 900ms ease-out, left 900ms ease-out' };

  return (
    <div className="relative aspect-video rounded-lg overflow-hidden bg-black border border-edge flex items-center justify-center">
      {showImage ? (
        <>
          <img
            src={cover}
            alt=""
            className="absolute inset-0 w-full h-full object-cover transition-[filter] duration-700"
            style={processing ? { filter: 'grayscale(1) brightness(0.4)' } : undefined}
            onError={() => setBroken(true)}
          />
          {processing && (
            <img
              src={cover}
              alt=""
              aria-hidden="true"
              className="absolute inset-0 w-full h-full object-cover"
              style={{ ...sweep, clipPath: `inset(0 ${100 - pct}% 0 0)` }}
            />
          )}
        </>
      ) : (
        <>
          {fallback}
          {processing && (
            <div
              className="absolute inset-y-0 left-0 bg-gradient-to-r from-viral/5 to-viral/20"
              style={{ transition: 'width 900ms ease-out', width: `${pct}%` }}
            />
          )}
        </>
      )}
      {processing && (
        <div
          className="absolute inset-y-0 w-0.5 -ml-px bg-white/90 shadow-[0_0_8px_rgba(255,255,255,0.7)]"
          style={{ ...sweep, left: `${pct}%` }}
        />
      )}
      {children}
    </div>
  );
}
