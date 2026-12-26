// The boxes that cover a W x H screen except the dialog on it: four around the
// dialog and one under each of its rounded corners. They reach half a pixel
// under the dialog's border so no gap can show at fractional positions.
export function scrimPieces(W, H, dialog, radius) {
  const l = Math.max(0, dialog.left + 0.5);
  const t = Math.max(0, dialog.top + 0.5);
  const r = Math.min(W, dialog.right - 0.5);
  const b = Math.min(H, dialog.bottom - 0.5);
  const c = Math.min(radius, (r - l) / 2, (b - t) / 2);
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
