// Run: node src/lib/editingStyle.selfcheck.ts (see scripts/check.sh)
import assert from "node:assert";
import {
  FRAME, STAGE_H, STAGE_W, closeShot, fitLine, fitText, lineWidth, listAbove, momentAt, placeMoments, rawShot, shotBox, shotFor, textWidth, MOMENT_KINDS,
} from "./editingStyle.ts";
import type { EditingLook, FramingConfig, StyleMoment } from "./types.ts";

const moment = (kind: string, startFrame = 0, endFrame = 30, more = {}) => ({ id: kind + startFrame, kind, startFrame, endFrame, ...more }) as StyleMoment;
const people = [{ cx: 0.49, top: 0.1, headHeight: 0.42 }, { cx: 0.5, top: 0.4, headHeight: 0.2 }, { cx: 0.3, top: 0.25, headHeight: 0.12 }];

for (const person of people) {
  for (const aspect of [16 / 9, 9 / 16, 1]) {
    const raw = shotBox(rawShot(person, aspect), person, aspect);
    assert(raw.top <= 0.01 && raw.top + raw.height >= STAGE_H - 0.01, "the untouched recording fills the stage");
    for (const kind of [...Object.keys(MOMENT_KINDS), null]) {
      const shot = shotFor(kind ? moment(kind) : null, person, aspect);
      const box = shotBox(shot, person, aspect);
      // A person cut off by the bottom of the source must never float.
      assert(box.top + box.height >= (shot.framed ? FRAME.y + FRAME.h : STAGE_H) - 0.01, `${kind} reaches the foot`);
      if (listAbove(aspect) && !shot.framed) assert(box.left <= 0.01 && box.left + box.width >= STAGE_W - 0.01, `${kind} hides the cut-off sides`);
    }
    for (const [kind, behind] of [...Object.keys(MOMENT_KINDS).map((k) => [k, false] as const), ["headline", true] as const]) {
      const shot = closeShot(moment(kind, 0, 30, { behind }), person, aspect, FRAME);
      const box = shotBox(shot, person, aspect);
      assert(box.top + box.height >= (shot.framed ? FRAME.y + FRAME.h : STAGE_H) - 0.01, `close ${kind} reaches the foot`);
      if (listAbove(aspect) && !shot.framed) assert(box.left <= 0.01 && box.left + box.width >= STAGE_W - 0.01, `close ${kind} hides the cut-off sides`);
    }
  }
}

// A word fills its box and never runs out of it.
const box = { x: 72, y: 300, w: 936, h: 238 };
for (const word of ["AI", "BEHIND ME", "A VERY LONG HEADLINE HERE", "ÉTÉ"]) {
  const f = fitLine(word, box);
  assert(f.w <= box.w + 0.01 && f.h <= box.h && f.x >= box.x - 0.01, word);
  assert(Math.abs(lineWidth(word, f.h) * f.stretch - f.w) < 0.01);
}

// Graphics follow the cuts: 1 s of the source (frames 30-60) is cut out.
for (const word of ["AI", "PEOPLE DON'T", "A VERY LONG HEADLINE HERE", "ÉTÉ"]) {
  const f = fitText(word, "black", { w: 1000, h: 300 });
  assert(textWidth(word, "black", f.size) * f.stretch <= 1000.01 && f.h <= 300.01, word);
}

const framing = {
  version: 2, source: { file: "", fps: 30, width: 1920, height: 1080, durationFrames: 120 }, faceTracks: [],
  cuts: [{ startFrame: 30, endFrame: 60 }], segments: [{ startFrame: 0, endFrame: 120, layout: "fill", trackedFaceIds: [] }],
} as unknown as FramingConfig;
const look = { moments: [moment("headline", 0, 70, { cues: [65] }), moment("card", 70, 120)] } as EditingLook;
const placed = placeMoments(framing, look, 30);
assert.deepStrictEqual(placed.map((p) => [p.moment.kind, p.from, p.to]), [["headline", 0, 40], ["card", 40, 90]]);
assert(Math.abs(placed[0].cues[0] - 35 / 30) < 1e-9, "a cue moves with its word");
assert.strictEqual(momentAt(placed, 39).now?.moment.kind, "headline");
assert.strictEqual(momentAt(placed, 40).before?.moment.kind, "headline");
assert.strictEqual(momentAt(placed, 90).now, null);
console.log("editingStyle selfcheck ok");
