// Run with: npm test
import assert from "node:assert/strict";
import { test } from "node:test";
import { Worker } from "node:worker_threads";
import { checkResult, checkSource, mixIn, skipScreenWaits, sliceWorker, untouchedPlan, whyNotFast } from "../src/fast-export.js";
import { Resources } from "../src/fast-procs.js";
import { cutOut, footageWindows } from "../src/fast-slice.js";
import { addText, blurredBackdrop, darken, fillBlack, frameBytes, pasteWindow, textPicture } from "../src/pixels.js";

const props = (over: object = {}, framing: object = {}) => ({
  sourceVideoUrl: "http://localhost:3100/output/a/src.mp4",
  width: 1080,
  height: 1920,
  subtitles: { style: { template: "hormozi" } },
  framing: { version: 3, source: {}, faceTracks: [], clips: [{ layout: "fill" }, { layout: "fit" }], ...framing },
  ...over,
});

test("only exports the fast path can reproduce are let through", () => {
  assert.equal(whyNotFast(props()), null);
  assert.equal(whyNotFast(props({}, { broll: [], overlays: [], audio: [], music: null })), null);
  for (const [width, height] of [[1080, 1080], [1080, 1350], [1920, 1080]]) assert.equal(whyNotFast(props({ width, height })), null);
  assert.equal(whyNotFast(props({}, { audio: [{ url: "/a/b.mp3" }, { url: "/a/b.WAV" }], music: { url: "/a/c.m4a" } })), null);
  assert.equal(whyNotFast(props({}, { overlays: [{ kind: "image", url: "/a/b.png" }] })), null);
  // What a real project saves (main.py and the editor).
  assert.equal(
    whyNotFast(
      props({}, {
        outputWidth: 1080, outputHeight: 1920, clipInFrame: 90, clipOutFrame: 990, captionsOriginFrame: 90, cuts: [],
        captionsInitialized: true, editedAt: "2026-01-01", subtitles: {}, sourceVolume: 0.5, clips: undefined,
        segments: [{ id: "seg-0", startFrame: 90, endFrame: 293, layout: "fill", trackedFaceIds: [0], cameraKeyframes: [], manualCrop: null }],
      })
    ),
    null
  );
  // A clip that was never edited, with captions drawn over it.
  assert.equal(whyNotFast(props({ framing: null })), null);
  assert.equal(whyNotFast(props({ framing: null, sourceVideoUrl: null, videoUrl: "/a/clip.mp4" })), null);
  const refused = [
    props({ sourceVideoUrl: null }),
    props({ framing: null, subtitles: { style: { template: "blend-difference" } } }),
    props({ framing: null, height: 1081 }),
    props({ height: 1081 }),
    props({ subtitles: { style: { template: "blend-difference" } } }),
    props({ subtitles: { style: { template: "script-blend" } } }),
    props({}, { broll: [{}] }),
    props({}, { overlays: [{ kind: "video", url: "/a/b.mp4" }] }),
    props({}, { overlays: [{ kind: "image", url: "/a/b.gif" }] }),
    props({}, { audio: [{ url: "/a/b.ogg" }] }),
    props({}, { music: { url: "x" } }),
    props({}, { clips: [{ layout: "somethingNew" }] }),
    props({}, { clips: [{ layout: "fill", somethingNew: 1 }] }),
    props({}, { somethingNew: 1 }),
    props({}, { transitions: { somethingNew: true } }),
    props({}, { transitions: { cutCrossfade: true, cutStyle: "zoom" } }),
  ];
  refused.forEach((p, i) => assert.ok(whyNotFast(p), `case ${i} should use the normal export`));
  process.env.RENDER_FAST_EXPORT = "0";
  assert.equal(whyNotFast(props()), "switched off");
  delete process.env.RENDER_FAST_EXPORT;
});

test("a clip that was never edited is shown whole, from start to end", () => {
  const src = { path: "", width: 1080, height: 1920, fps: 30, frames: 900 };
  const plan = untouchedPlan(src, 900, 1080, 1920, 30);
  assert.equal(plan.unsupported, null);
  assert.deepEqual(footageWindows(src, plan.clips[0], 30)[0](899), [899, 0, 1080, 1080, 0, 0, 1920, 1920, 0]);
  assert.equal(untouchedPlan({ ...src, width: 540, height: 960 }, 900, 1080, 1920, 30).unsupported, null);
  assert.equal(untouchedPlan(src, 902, 1080, 1920, 30).unsupported, null, "rounding");
  assert.match(untouchedPlan(src, 930, 1080, 1920, 30).unsupported!, /shorter/);
  assert.match(untouchedPlan({ ...src, height: 1080 }, 900, 1080, 1920, 30).unsupported!, /shape/);
});

test("unusual sources are refused", () => {
  const probe = (v: object = {}, a: object | null = {}) => ({
    streams: [
      { codec_type: "video", height: 1080, pix_fmt: "yuv420p", r_frame_rate: "30/1", avg_frame_rate: "30/1", start_time: "0", nb_frames: "300", ...v },
      ...(a ? [{ codec_type: "audio", start_time: "0", ...a }] : []),
    ],
  });
  assert.equal(checkSource(probe()), null);
  assert.equal(checkSource(probe({ r_frame_rate: "30000/1001", avg_frame_rate: "30000/1001" })), null);
  for (const v of [
    { avg_frame_rate: "28/1" }, { pix_fmt: "yuv420p10le" }, { color_transfer: "smpte2084" }, { color_range: "pc" },
    { sample_aspect_ratio: "4:3" }, { side_data_list: [{ rotation: -90 }] }, { field_order: "tt" }, { start_time: "0.5" },
    { nb_frames: undefined }, { height: 480 },
  ]) {
    assert.ok(checkSource(probe(v)), JSON.stringify(v));
  }
  assert.ok(checkSource(probe({}, null)));
});

test("added sounds land on their own frame and add up", () => {
  const sum = new Int32Array(1600 * 2 * 2); // two frames at 30 fps
  // One sample too many, as Remotion's rounding gives: must not spill into the next frame.
  mixIn(sum, new Int16Array(1601 * 2).fill(20000), 0, 30);
  mixIn(sum, new Int16Array(1600 * 2).fill(20000), 0, 30);
  mixIn(sum, new Int16Array(1601 * 2).fill(5), 1, 30);
  assert.deepEqual([sum[0], sum[3199], sum[3200], sum[6399]], [40000, 40000, 5, 5]);
});

const W = 16, H = 16;
const flat = (y: number, c = 128) => {
  const b = Buffer.alloc(frameBytes(W, H), c);
  b.fill(y, 0, W * H);
  return b;
};

test("a window is cut from the right place, with fractions blended", () => {
  const src = Buffer.alloc(frameBytes(32, 32), 128);
  for (let i = 0; i < 32 * 32; i++) src[i] = (i % 32) * 4;
  const out = flat(0);
  pasteWindow(out, W, H, 0, 0, W, H, src, 32, 32, 6, 0);
  assert.equal(out[0], 24);
  assert.equal(out[W * 3 + 5], 44);
  pasteWindow(out, W, H, 0, 0, W, H, src, 32, 32, 6.5, 3.5);
  assert.equal(out[0], 26);
  // At the far edge there is no neighbour to blend with.
  pasteWindow(out, W, H, 0, 0, W, H, src, 32, 32, 16, 16);
  assert.equal(out[W * H - 1], 124);
});

test("a still camera lands on whole pixels, a moving one keeps its fractions", () => {
  const scale = 1920 / 1080;
  const still = cutOut([1103.23, 1103.23, 1103.2300001], 1080, scale, 1920);
  assert.ok(still.start % 2 === 0 && still.length % 2 === 0 && still.big % 2 === 0);
  assert.ok(still.at.every((v) => v === still.at[0] && Number.isInteger(v)));
  // The middle of the window shows the source pixel it should.
  const middle = still.start + ((still.at[0] + 540) * still.length) / still.big;
  assert.ok(Math.abs(middle - (1103.23 + 540) / scale) < 0.3, String(middle));

  const moving = cutOut([1200, 1200.4, 1230], 1080, scale, 1920);
  assert.ok(Math.abs(moving.at[1] - moving.at[0] - 0.4) < 0.01);
  assert.ok(moving.at[2] + 1080 <= moving.big);
  const edge = cutOut([1920 * scale - 1080], 1080, scale, 1920);
  assert.ok(edge.start + edge.length <= 1920 && edge.at[0] + 1080 <= edge.big);
});

test("fades and see-through text land on the expected brightness", () => {
  const out = flat(200);
  darken(out, W, H, 0.5);
  assert.equal(out[0], 100);
  assert.equal(out[W * H], 128);
  fillBlack(out, W, H);
  assert.equal(out[0], 0);

  const rgba = new Uint8Array(W * 4 * 4); // 4 rows, white at half strength in row 1
  for (let x = 0; x < W; x++) rgba.set([255, 255, 255, 128], (W + x) * 4);
  const text = textPicture(rgba, W, 4);
  assert.equal(text.inkOnTop, false);
  const frame = flat(100);
  addText(frame, W, H, text, 8);
  assert.equal(frame[W * 8], 100);
  assert.ok(Math.abs(frame[W * 9] - 178) <= 1, String(frame[W * 9]));
  assert.ok(Math.abs(frame[W * H + 4 * 8] - 128) <= 1, "white text must not tint the picture");
});

test("the blurred backdrop keeps a flat colour flat", () => {
  const w = 160, h = 160;
  const pic = Buffer.alloc(frameBytes(w, h), 128);
  pic.fill(100, 0, w * h);
  const out = Buffer.alloc(frameBytes(w, h));
  // A box far larger than the canvas: no black reaches the middle.
  blurredBackdrop(w, h, { left: -400, top: -400, width: 960, height: 960 }, w, h, 0, 0)(out, pic);
  assert.ok(Math.abs(out[80 * w + 80] - 70) <= 1, String(out[80 * w + 80]));
  assert.ok(Math.abs(out[w * h + 40 * 80 + 40] - 128) <= 1);
});

test("a finished file with missing frames or sound is not accepted", () => {
  const video = { codec_type: "video", nb_frames: "600" }, audio = { codec_type: "audio", duration: "20.02" };
  assert.equal(checkResult({ streams: [video, audio] }, 600, 30), null);
  assert.match(checkResult({ streams: [{ ...video, nb_frames: "599" }, audio] }, 600, 30)!, /599 frames/);
  assert.match(checkResult({ streams: [video, { ...audio, duration: "12" }] }, 600, 30)!, /sound/);
  assert.match(checkResult({ streams: [video] }, 600, 30)!, /without/);
});

test("something that never stops does not hold up the export", async () => {
  const res = new Resources(50);
  let closed = false;
  res.add(() => new Promise(() => {}));
  res.add(() => (closed = true));
  await res.close();
  assert.ok(closed);
});

test("a slice's thread starts when the .ts files are run directly (npm run dev)", async () => {
  const workerData = { plan: { clips: [], dim: [] }, from: 0, to: 0, width: 64, height: 64, encoderArgs: [] };
  const worker = new Worker(sliceWorker, { workerData });
  try {
    // The first thing a slice does is ask for its text.
    const first = await new Promise<{ type: string }>((resolve, reject) => {
      worker.once("message", resolve);
      worker.once("error", reject);
    });
    assert.equal(first.type, "text");
  } finally {
    await worker.terminate();
  }
});

test("the sound tab does not wait for the screen", async () => {
  const page: any = ((globalThis as any).window = {});
  const Real = MessageChannel;
  let channel: any;
  globalThis.MessageChannel = class extends Real {
    constructor() {
      super();
      channel = this;
    }
  } as any;
  try {
    skipScreenWaits();
    const ran: string[] = [];
    let never = true;
    page.requestAnimationFrame(() => {
      ran.push("first");
      page.requestAnimationFrame(() => ran.push("asked for by the first"));
    });
    page.cancelAnimationFrame(page.requestAnimationFrame(() => (never = false)));
    page.requestAnimationFrame(() => ran.push("second"));
    assert.deepEqual(ran, [], "never runs inside the call, like the real one");
    const start = Date.now();
    for (let i = 0; i < 300; i++) await new Promise((r) => page.requestAnimationFrame(r));
    assert.deepEqual(ran, ["first", "second", "asked for by the first"]);
    assert.ok(never, "cancelled");
    assert.ok(Date.now() - start < 2500, "a screen would need 5 seconds");
  } finally {
    channel?.port1.close(); // or this process never ends
    globalThis.MessageChannel = Real;
    delete (globalThis as any).window;
  }
});
