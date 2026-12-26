/**
 * Assert-based self-check for dragging the edges of timeline blocks.
 * Run: `node src/components/editor/timelineDrag.selfcheck.mjs` (from dashboard/).
 */
import assert from 'node:assert';
import { dragPatch } from './timelineDrag.js';

const FPS = 30;
const framing = (ranges, srcFps = 30) => ({
    source: { fps: srcFps, durationFrames: 400 },
    clips: ranges.map(([sourceStart, sourceEnd], i) => ({ id: `c${i}`, sourceStart, sourceEnd })),
});
const trimEnd = (f, item, deltaOut) => {
    const { startFrame, endFrame } = dragPatch(f, item, { kind: 'item-trim', lane: 'text', edge: 'out', deltaOut }, FPS, 1000);
    return [startFrame, endFrame];
};
const text = { startFrame: 150, endFrame: 180 };

// The next clip comes from earlier in the source: the block can shrink but
// never collapses, not on a plain click and not when dragged past the clip.
const reordered = framing([[150, 180], [0, 30]]);
assert.deepStrictEqual(trimEnd(reordered, text, 0), [150, 180]);
assert.deepStrictEqual(trimEnd(reordered, text, -10), [150, 170]);
assert.deepStrictEqual(trimEnd(reordered, text, 5), [150, 180]);

// On the last clip the end can go back out to exactly the clip's end.
const single = framing([[0, 180]]);
assert.deepStrictEqual(trimEnd(single, { startFrame: 150, endFrame: 170 }, 10), [150, 180]);
assert.deepStrictEqual(trimEnd(single, text, 20), [150, 180]);

// The next clip carries on further down the source: the end follows into it.
assert.deepStrictEqual(trimEnd(framing([[100, 180], [200, 300]]), text, 15), [150, 215]);

// Source at 60 fps: one timeline frame is two source frames.
assert.deepStrictEqual(trimEnd(framing([[0, 200]], 60), text, -5), [150, 170]);

console.log('timelineDrag selfcheck: ok');
