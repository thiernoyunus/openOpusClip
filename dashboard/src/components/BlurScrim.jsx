import { useLayoutEffect, useRef, useState } from 'react';
import { scrimPieces } from '../lib/scrimPieces';

const PIECES = 8;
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
      const W = scrim.offsetWidth;
      const H = scrim.offsetHeight;
      const page = scrim.getBoundingClientRect();
      const box = dialog.getBoundingClientRect();
      const k = W / page.width || 1; // the text size setting zooms the page
      const pieces = scrimPieces(W, H, {
        left: (box.left - page.left) * k,
        top: (box.top - page.top) * k,
        right: (box.right - page.left) * k,
        bottom: (box.bottom - page.top) * k,
      }, parseFloat(getComputedStyle(dialog).borderTopLeftRadius) || 0);
      pieces.forEach(([left, top, width, height], i) => {
        const piece = scrim.children[i];
        const px = (o) => Object.fromEntries(Object.entries(o).map(([key, v]) => [key, `${v}px`]));
        Object.assign(piece.style, px({ left, top, width, height }));
        // Each piece is a window onto the same full-screen blur, so no seams.
        Object.assign(piece.firstElementChild.style, px({ left: -left, top: -top, width: W, height: H }));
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
      className={`blur-scrim fixed inset-0 flex items-center justify-center ${settled ? '' : `${tint} backdrop-blur-sm`} ${className}`}
      {...props}
    >
      {settled && Array.from({ length: PIECES }, (_, i) => (
        <div key={i} className="absolute -z-10 overflow-hidden pointer-events-none">
          <div className={`absolute ${tint} backdrop-blur-sm`} />
        </div>
      ))}
      {children}
    </div>
  );
}
