import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { checkJoin } from "../src/fast-export.js";
import { comparable, fingerprints, frameFingerprints, newFrames, pastExports, planPieces, remember } from "../src/reuse.js";

const names = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => `f${from + i}`);
/** An export of 300 frames that can be cut every 50. */
const old = { frames: names(0, 300), keyframes: [0, 50, 100, 150, 200, 250] };

test("only the stretches with a changed frame are made again", () => {
  assert.deepStrictEqual(planPieces(old, old.frames), [{ from: 0, to: 300, old: 0 }]);
  const changed = [...old.frames];
  changed[120] = "new";
  const pieces = planPieces(old, changed);
  assert.deepStrictEqual(pieces, [
    { from: 0, to: 100, old: 0 }, { from: 100, to: 150, old: undefined }, { from: 150, to: 300, old: 150 },
  ]);
  assert.strictEqual(newFrames(pieces), 50);
  assert.strictEqual(newFrames(planPieces(old, names(1000, 1300))), 300);
});

test("frames that moved are found, and every output frame is covered once", () => {
  const moved = [...names(150, 300), ...names(0, 70), ...names(500, 540)];
  const pieces = planPieces(old, moved);
  let at = 0;
  for (const p of pieces) {
    assert.strictEqual(p.from, at);
    assert.ok(p.to - p.from >= 30, "no piece too short to join");
    if (p.old !== undefined) assert.deepStrictEqual(moved.slice(p.from, p.to), old.frames.slice(p.old, p.old + p.to - p.from));
    at = p.to;
  }
  assert.strictEqual(at, moved.length);
  assert.ok(newFrames(pieces) < moved.length);
});

test("a wrong copy or a late picture in the joined file is noticed", () => {
  const file = (hashes: string[]) => hashes.map((data_hash, i) => ({ pts: i * 3000, data_hash }));
  const pieces = [{ from: 0, to: 1 }, { from: 1, to: 3, old: 0 }];
  const before = file(["a", "b"]);
  assert.strictEqual(checkJoin(file(["x", "a", "b"]), before, pieces, 30), null);
  assert.match(checkJoin(file(["x", "b", "a"]), before, pieces, 30)!, /not the copied one/);
  assert.match(checkJoin(file(["x", "a"]), before, pieces, 30)!, /not the copied one/);
  const late = file(["x", "a", "b"]);
  late[2].pts += 3000;
  assert.match(checkJoin(late, before, pieces, 30)!, /not on time/);
});

test("anything that can change a frame changes its fingerprint", () => {
  const panel = { left: 0, top: 0, width: 1080, height: 1920, videoW: 3413, videoH: 1920, x: [0], y: [0] };
  const make = (over: { dim?: number; text?: string; footage?: number; left?: number }) =>
    frameFingerprints(
      { unsupported: null, volume: 1, dim: [over.dim ?? 0], clips: [{ frames: 1, trimBefore: 0, background: null, panels: [{ ...panel, left: over.left ?? 0 }] }] } as any,
      [[() => over.footage ?? 7]], [[over.text ?? "hi"]]
    )[0];
  const all = [make({}), make({ dim: 0.5 }), make({ text: "ho" }), make({ footage: 8 }), make({ left: 2 })];
  assert.strictEqual(new Set(all).size, all.length);
  assert.strictEqual(make({}), all[0]);
});

test("a project setting the comparison doesn't know about means no comparison", () => {
  const plan = { unsupported: null, volume: 1, dim: [], clips: [{ frames: 1, trimBefore: 0, background: null, panels: [] }] } as any;
  assert.strictEqual(comparable({ framing: {} }, plan), true);
  assert.strictEqual(comparable({ framing: {} }, { ...plan, tint: "red" }), false);
  assert.strictEqual(comparable({ framing: { broll: [{}] } }, plan), false);
  assert.strictEqual(comparable({ framing: { overlays: [{}] } }, plan), false);
});

test("a swapped file, an edit or a new app version never gets the old video", (t) => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "reuse-"));
  t.after(() => fs.rmSync(out, { recursive: true }));
  const job = path.join(out, "job");
  fs.mkdirSync(job);
  const source = path.join(job, "a_source.mp4");
  fs.writeFileSync(source, "footage");
  const props = (port: number, more: object = {}) => ({
    width: 1080, height: 1920, fps: 30, videoUrl: "changes with every export",
    sourceVideoUrl: `http://127.0.0.1:${port}/output/job/a_source.mp4`, framing: { editedAt: `${port}`, ...more },
  });
  const first = fingerprints(props(1), out, "v1")!;
  assert.deepStrictEqual(fingerprints(props(2), out, "v1"), first); // another port or a mere save
  assert.notStrictEqual(fingerprints(props(1, { cuts: [1] }), out, "v1")!.inputs, first.inputs);
  assert.notStrictEqual(fingerprints(props(1), out, "v2")!.basis, first.basis);
  // A file that isn't here can't be checked for changes.
  assert.strictEqual(fingerprints(props(1, { audio: [{ url: "https://example.com/a.mp3" }] }), out, "v1"), null);
  fs.writeFileSync(source, "other footage");
  assert.notStrictEqual(fingerprints(props(1), out, "v1")!.basis, first.basis);

  const made = path.join(job, "remotion_0_1.mp4");
  fs.writeFileSync(made, "video");
  remember(0, made, { ...first, frames: ["a"], keyframes: [0] });
  assert.strictEqual(pastExports(job, 0)[0].file, made);
  assert.deepStrictEqual(pastExports(job, 1), []); // another clip
  fs.writeFileSync(made, "half");
  assert.deepStrictEqual(pastExports(job, 0), []);
  for (let i = 2; i < 12; i++) {
    const file = path.join(job, `remotion_0_${i}.mp4`);
    fs.writeFileSync(file, "video");
    remember(0, file, { ...first, frames: ["a"], keyframes: [0] });
  }
  assert.strictEqual(pastExports(job, 0).length, 5);
  fs.writeFileSync(path.join(job, "remotion_0.reuse.json"), "{broken");
  assert.deepStrictEqual(pastExports(job, 0), []);
});
