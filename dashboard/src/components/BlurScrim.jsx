import { useLayoutEffect, useRef, useState } from 'react';
import { scrimPieces } from '../lib/scrimPieces';

const PIECES = 8;
const MARGIN = 16;
let openScrims = 0;

// The darkened, blurred page behind a dialog. Its last child is the dialog,
// which must have a solid background. `tint` is the darkening class.
//
// The browser redraws a whole blurred area whenever anything on top of it or
// under it moves, so one spinner over a full-screen blur kept a processor core
// (or the graphics chip) busy for as long as the dialog was open. So once the
// dialog has faded in, the blur is only drawn around it, and spinners on the
// blurred page stand still. It looks the same.
export default function BlurScrim({ tint, className = '', children, ...props }) {
  const scrimRef = useRef(null);
  const [settled, setSettled] = useState(false);

  // One full blur while fading in: the page still shows through the dialog.
  useLayoutEffect(() => {
    let alive = true;
    const scrim = scrimRef.current;
    const fades = [scrim, scrim.lastElementChild].flatMap((el) => el.getAnimations());
    Promise.allSettled(fades.map((a) => a.finished)).then(() => alive && setSettled(true));
    return () => { alive = false; };
  }, []);

  useLayoutEffect(() => {
    if (!settled) return undefined;
    const scrim = scrimRef.current;
    const dialog = scrim.lastElementChild;
    const place = () => {
      const page = scrim.getBoundingClientRect();
      const box = dialog.getBoundingClientRect();
      // The text size setting zooms the page, so 1px in a style isn't 1px here.
      const zoom = scrim.currentCSSZoom || page.width / scrim.offsetWidth || 1;
      const px = (o) => Object.fromEntries(Object.entries(o).map(([key, v]) => [key, `${v / zoom}px`]));
      const radius = (parseFloat(getComputedStyle(dialog).borderTopLeftRadius) || 0) * zoom;
      scrimPieces(page.width, page.height, box, radius, window.devicePixelRatio).forEach(([left, top, width, height], i) => {
        const piece = scrim.children[i];
        Object.assign(piece.style, px({ left, top, width, height }));
        // Blur a margin around the piece too (4px blur reaches 12px), so what
        // shows is the same as one full-screen blur.
        const x = Math.max(0, left - MARGIN);
        const y = Math.max(0, top - MARGIN);
        Object.assign(piece.firstElementChild.style, px({
          left: x - left,
          top: y - top,
          width: Math.min(page.width, left + width + MARGIN) - x,
          height: Math.min(page.height, top + height + MARGIN) - y,
        }));
      });
    };
    place();
    // Styles are set here, not through state, so they change in the same frame.
    const resized = new ResizeObserver(place);
    resized.observe(scrim);
    resized.observe(dialog);
    openScrims += 1;
    document.documentElement.classList.add('page-behind-blur');
    return () => {
      resized.disconnect();
      openScrims -= 1;
      if (openScrims === 0) document.documentElement.classList.remove('page-behind-blur');
    };
  }, [settled]);

  return (
    <div
      ref={scrimRef}
      className={`blur-scrim fixed inset-0 flex items-center justify-center ${tint} ${settled ? '' : 'backdrop-blur-sm'} ${className}`}
      {...props}
    >
      {settled && Array.from({ length: PIECES }, (_, i) => (
        <div key={i} className="absolute -z-10 overflow-hidden pointer-events-none">
          <div className="absolute backdrop-blur-sm" />
        </div>
      ))}
      {children}
    </div>
  );
}
