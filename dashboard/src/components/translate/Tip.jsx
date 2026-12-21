import { cloneElement, useState } from 'react';
import { createPortal } from 'react-dom';

// A hover tip that shows at once (the browser's own title tip waits about a
// second). Drawn in a portal so scrolling lists can't clip it.
export default function Tip({ text, children, side = 'top' }) {
  const [at, setAt] = useState(null);
  if (!text) return children;
  const show = (e) => {
    const r = e.currentTarget.getBoundingClientRect();
    setAt({ x: r.left + r.width / 2, y: side === 'top' ? r.top - 6 : r.bottom + 6 });
  };
  const hide = () => setAt(null);
  const child = cloneElement(children, {
    onMouseEnter: (e) => { show(e); children.props.onMouseEnter?.(e); },
    onMouseLeave: (e) => { hide(); children.props.onMouseLeave?.(e); },
    onFocus: (e) => { show(e); children.props.onFocus?.(e); },
    onBlur: (e) => { hide(); children.props.onBlur?.(e); },
    onMouseDown: (e) => { hide(); children.props.onMouseDown?.(e); },
  });
  return (
    <>
      {child}
      {at && createPortal(
        <div
          role="tooltip"
          className="fixed z-[100] pointer-events-none max-w-[260px] px-2 py-1 rounded-md bg-zinc-800 border border-white/10 text-[11px] leading-snug text-zinc-100 shadow-lg"
          style={{
            left: Math.min(Math.max(at.x, 140), window.innerWidth - 140),
            top: at.y,
            transform: `translate(-50%, ${side === 'top' ? '-100%' : '0'})`,
          }}
        >
          {text}
        </div>,
        document.body,
      )}
    </>
  );
}
