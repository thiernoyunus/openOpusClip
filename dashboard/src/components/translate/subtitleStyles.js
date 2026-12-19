// TV-style subtitle looks. The ids match translate.STYLES (the burned-in
// export), so the preview looks like the exported video.

const outline = (px, color = '#000') => [
  `${px}px 0 ${color}`, `-${px}px 0 ${color}`, `0 ${px}px ${color}`, `0 -${px}px ${color}`,
  `${px}px ${px}px ${color}`, `-${px}px ${px}px ${color}`, `${px}px -${px}px ${color}`, `-${px}px -${px}px ${color}`,
].join(', ');

export const SUBTITLE_PRESETS = [
  { id: 'netflix', name: 'Streaming', help: 'White with a thin outline, like Netflix' },
  { id: 'bbc', name: 'Broadcast', help: 'White on a black box, like BBC' },
  { id: 'yellow', name: 'Classic yellow', help: 'Bold yellow, common on lectures' },
  { id: 'box', name: 'Soft box', help: 'White on a see-through box' },
];

// Style for the subtitle text span at a given font size in px.
export function lineStyle(preset, fontPx) {
  const base = {
    fontFamily: 'Arial, Helvetica, sans-serif',
    fontSize: `${fontPx}px`,
    lineHeight: 1.25,
    color: '#fff',
    whiteSpace: 'pre-wrap',
  };
  const o = Math.max(1, fontPx / 22);
  switch (preset) {
    case 'bbc':
      return { ...base, background: '#000', padding: '0.05em 0.3em', boxDecorationBreak: 'clone', WebkitBoxDecorationBreak: 'clone' };
    case 'yellow':
      return { ...base, color: '#FFE600', fontWeight: 700, textShadow: `${outline(o * 1.2)}, 0 ${o * 2}px ${o * 3}px rgba(0,0,0,.6)` };
    case 'box':
      return { ...base, background: 'rgba(0,0,0,.6)', padding: '0.05em 0.35em', borderRadius: '0.15em', boxDecorationBreak: 'clone', WebkitBoxDecorationBreak: 'clone' };
    case 'netflix':
    default:
      return { ...base, textShadow: `${outline(o)}, 0 ${o * 1.5}px ${o * 3}px rgba(0,0,0,.7)` };
  }
}

// ~5.5% of the picture's short side, capped so a 42-character line fits a
// narrow frame. Same sizing as the export (translate.to_ass).
export const fontPxFor = (width, height, size = 1) => {
  const fit = (width * 0.84) / (42 * 0.52);
  return Math.max(8, Math.min(Math.min(width, height) * 0.055, fit) * size);
};
