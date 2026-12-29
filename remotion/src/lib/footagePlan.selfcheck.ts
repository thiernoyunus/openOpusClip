/**
 * Self-check for the fast export's footage plan. No framework.
 * Run: `node remotion/src/lib/footagePlan.selfcheck.ts` (Node >= 22 strips the types).
 */
import assert from "node:assert";
import { footagePlan } from "./footagePlan.ts";
import type { ShortVideoProps } from "./types.ts";

const props = (clips: object[], framing: object = {}) =>
  ({
    fps: 30,
    width: 1080,
    height: 1920,
    framing: {
      version: 3,
      source: { file: "x.mp4", fps: 25, width: 1920, height: 1080, durationFrames: 1000 },
      faceTracks: [],
      clips: clips.map((c, i) => ({ id: `c${i}`, trackedFaceIds: [], manualCrop: null, cameraKeyframes: [], ...c })),
      ...framing,
    },
  }) as unknown as ShortVideoProps;

// Two pieces of a 25 fps source, played at 30.
const plan = footagePlan(
  props([
    { sourceStart: 50, sourceEnd: 100, layout: "fill" },
    { sourceStart: 200, sourceEnd: 225, layout: "fit" },
  ])
);
assert.strictEqual(plan.unsupported, null);
assert.deepStrictEqual(plan.clips.map((c) => [c.frames, c.trimBefore]), [[60, 60], [30, 240]]);

// "fill" with no camera moves: the middle of the picture, at full height.
const fill = plan.clips[0].panels[0];
assert.strictEqual(fill.videoH, 1920);
assert.ok(Math.abs(fill.x[0] - (fill.videoW - 1080) / 2) < 1);
assert.strictEqual(fill.x.length, 60);

// "fit": the whole picture across the width, in front of its enlarged copy.
const { panels, background } = plan.clips[1];
assert.strictEqual(panels[0].width, 1080);
assert.ok(background && Math.abs(background.width - 1080 * 1.3) < 1e-6);

// Any other canvas shape ignores the layouts: one crop, or the whole picture if it is as wide.
const shaped = (width: number, height: number) => {
  const p = footagePlan({ ...props([{ sourceStart: 0, sourceEnd: 50, layout: "fit" }]), width, height });
  assert.strictEqual(p.unsupported, null);
  assert.strictEqual(p.clips[0].background, null);
  return p.clips[0].panels[0];
};
assert.deepStrictEqual([shaped(1080, 1080).videoH, Math.round(shaped(1080, 1080).x[0])], [1080, 420]);
assert.deepStrictEqual([shaped(1920, 1080).videoW, shaped(1920, 1080).x[0]], [1920, 0]);

// Side-by-side people are one panel each.
const split = footagePlan(props([{ sourceStart: 0, sourceEnd: 50, layout: "split" }]));
assert.deepStrictEqual(split.clips[0].panels.map((p) => [p.top, p.height]), [[0, 960], [960, 960]]);

// Anything it can't describe is handed back, not approximated.
assert.ok(
  footagePlan(props([{ sourceStart: 0, sourceEnd: 50, layout: "fill", manualCrop: { x: 0.9, y: 0, w: 0.3, h: 1 } }]))
    .unsupported,
  "crop past the edge"
);

// Fades come out as darkness per output frame.
const faded = footagePlan(props([{ sourceStart: 0, sourceEnd: 50, layout: "fill" }], { transitions: { fadeIn: true } }));
assert.strictEqual(faded.dim[0], 1);
assert.strictEqual(faded.dim[30], undefined);

console.log("footagePlan.selfcheck: ok");
