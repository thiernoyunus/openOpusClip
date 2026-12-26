// The boxes that cover a W x H screen except the dialog on it: four around the
// dialog and one under each of its rounded corners. Their edges sit on whole
// screen pixels, on or just under the dialog's border: a box ending halfway a
// pixel would blend with its neighbour and leave a visible line.
export function scrimPieces(W, H, dialog, radius, pixelRatio = 1) {
  const start = (v) => (Math.floor(v * pixelRatio) + 1) / pixelRatio;
  const end = (v) => (Math.ceil(v * pixelRatio) - 1) / pixelRatio;
  const l = Math.max(0, start(dialog.left));
  const t = Math.max(0, start(dialog.top));
  const r = Math.min(W, end(dialog.right));
  const b = Math.min(H, end(dialog.bottom));
  const c = Math.min(Math.ceil(radius), Math.floor((r - l) / 2), Math.floor((b - t) / 2));
  return [
    [0, 0, W, t],
    [0, b, W, H - b],
    [0, t, l, b - t],
    [r, t, W - r, b - t],
    [l, t, c, c],
    [r - c, t, c, c],
    [l, b - c, c, c],
    [r - c, b - c, c, c],
  ];
}
