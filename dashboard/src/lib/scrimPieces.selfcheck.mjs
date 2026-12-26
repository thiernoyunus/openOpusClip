// Run: node src/lib/scrimPieces.selfcheck.mjs
import assert from 'node:assert/strict';
import { scrimPieces } from './scrimPieces.js';

const inside = (pieces, x, y) => pieces.filter(([l, t, w, h]) => x >= l && x < l + w && y >= t && y < t + h).length;

for (const ratio of [1, 1.25, 2]) for (const [W, H, dialog, radius] of [
  [1440, 900, { left: 271.5, top: 92, right: 1167.5, bottom: 780 }, 16],
  [1440, 900, { left: 432, top: 255, right: 1008, bottom: 617 }, 12],
  [400, 300, { left: 0, top: 0, right: 400, bottom: 300 }, 12], // fills the screen
  [300, 200, { left: 16, top: -40, right: 284, bottom: 240 }, 12], // taller than the screen
]) {
  const pieces = scrimPieces(W, H, dialog, radius, ratio);
  assert.ok(pieces.every(([, , w, h]) => w >= 0 && h >= 0));
  const whole = (v) => Math.abs(v * ratio - Math.round(v * ratio)) < 1e-6;
  assert.ok(pieces.slice(0, 4).flat().every(whole) || W * ratio % 1 || H * ratio % 1, 'edges on whole pixels');
  for (let x = 0.25; x < W; x += 1) {
    for (let y = 0.25; y < H; y += 1) {
      // The outermost pixel is the dialog's own edge, drawn on whole pixels too.
      const outside = x < dialog.left - 1 || x >= dialog.right + 1 || y < dialog.top - 1 || y >= dialog.bottom + 1;
      const n = inside(pieces, x, y);
      assert.ok(n <= 1, 'pieces must not overlap: that would darken twice');
      if (outside) assert.equal(n, 1, `hole at ${x},${y}`);
    }
  }
  // Nothing under the middle of the dialog: that is where things move.
  assert.equal(inside(pieces, (dialog.left + dialog.right) / 2, (dialog.top + dialog.bottom) / 2), 0);
}
console.log('scrimPieces: ok');
