import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";
import {
  openBrowser,
  RenderInternals,
  selectComposition,
  type OpenGlRenderer,
} from "@remotion/renderer";
import { Resources, finished } from "./fast-procs.js";
import { footageWindows, type FromSlice, type Plan, type SliceJob, type Source, type TextLayer, type ToSlice } from "./fast-slice.js";
import { comparable, frameFingerprints, newFrames, planPieces, type PastExport, type Piece } from "./reuse.js";

/**
 * Fast export: the normal export screenshots a browser for every single frame,
 * which is nearly all of the waiting. Here the browser only draws the text
 * (captions, text boxes) and only once per distinct picture of it; ffmpeg
 * cuts and scales the footage, and this file lays the two on top of each other.
 *
 * Only for exports it can reproduce faithfully: whyNotFast(), checkSource() and
 * footagePlan() (remotion/src/lib/footagePlan.ts) turn everything else away, and
 * any error here makes the caller fall back to the normal export.
 *
 * Uses Remotion's own ffmpeg, like the rest of this service. That build has very
 * few filters (no overlay, blur or fps), hence the pixel work in pixels.ts.
 */

const LOG = "[fast-export]";
/** Give up (and fall back) when nothing has moved for this long. */
const STALL_MS = 60_000;
/** Decoded audio is held in memory (~11 MB a minute). */
const MAX_SOURCE_SPAN_SEC = 20 * 60;
const SAMPLE_RATE = 48000;
/** Slices shorter than this don't win back what starting one costs. */
const MIN_SLICE_FRAMES = 60;
/** Decoders at work at once (one per panel per slice): each holds ~20 frames. */
const MAX_DECODERS = 8;
/** Threads for each slice's decoder and encoder. */
const threadsEach = (slices: number) => Math.max(1, Math.ceil(os.availableParallelism() / slices));
/** With more than this to make new, copying the rest isn't worth the bother. */
const MAX_REDO = 0.6;
/** Frames whose text is laid out at once when looking for changes. */
const LOOK = 30;

/** Framing fields this file knows about. A new one means: use the normal export. */
const KNOWN_FRAMING = new Set([
  "version", "source", "faceTracks", "clips", "segments", "clipInFrame", "clipOutFrame",
  "captionsOriginFrame", "cuts", "subtitles", "textOverlays", "music", "transitions",
  "broll", "overlays", "audio", "sourceVolume",
  // Bookkeeping that doesn't change the picture.
  "outputWidth", "outputHeight", "captionsInitialized", "editedAt",
]);
/** The same for one clip (or, in older projects, one segment). */
const KNOWN_CLIP = new Set([
  "id", "sourceStart", "sourceEnd", "startFrame", "endFrame", "layout", "trackedFaceIds",
  "cameraKeyframes", "manualCrop", "panelCrops", "captionPlacement",
]);
const KNOWN_TRANSITIONS = new Set(["fadeIn", "fadeOut", "cutCrossfade", "cutStyle"]);
const KNOWN_LAYOUTS = new Set(["fill", "fit", "split", "three", "four", "screenshare", "gameplay"]);

/* eslint-disable @typescript-eslint/no-explicit-any */
/** null = this export may take the fast path; otherwise the reason it can't. */
export const whyNotFast = (p: any): string | null => {
  if (process.env.RENDER_FAST_EXPORT === "0") return "switched off";
  if (p?.framing && !p.sourceVideoUrl) return "edits without their source";
  if (p.width % 2 || p.height % 2) return "odd canvas size";
  // Its colours depend on the footage underneath.
  if (["blend-difference", "script-blend"].includes(p.subtitles?.style?.template)) return "blend caption style";
  const f = p.framing;
  if (!f) return null; // never edited: see untouchedPlan()
  const clips = [...(f.clips ?? []), ...(f.segments ?? [])];
  const unknown =
    Object.keys(f).find((k) => !KNOWN_FRAMING.has(k)) ??
    clips.flatMap((c) => Object.keys(c)).find((k) => !KNOWN_CLIP.has(k)) ??
    Object.keys(f.transitions ?? {}).find((k) => !KNOWN_TRANSITIONS.has(k));
  if (unknown) return `unknown setting ${unknown}`;
  if (f.broll?.length || f.overlays?.some((o: any) => o.kind !== "image")) return "b-roll";
  // Other kinds may move (GIF, WebP).
  if (f.overlays?.some((o: any) => !/\.(png|jpe?g)$/i.test(o.url))) return "image that may be animated";
  // The normal export shifts .ogg sound slightly where its slices meet; others are untested.
  if ([f.music, ...(f.audio ?? [])].some((a: any) => a && !/\.(mp3|m4a|wav)$/i.test(a.url))) return "other sound format";
  if (f.transitions?.cutCrossfade && f.transitions.cutStyle === "zoom") return "zoom cuts";
  const layout = clips.find((c) => !KNOWN_LAYOUTS.has(c.layout));
  if (layout) return `layout ${layout.layout}`;
  return null;
};

/**
 * What footagePlan() (remotion/src/lib/footagePlan.ts) is for edited clips, for one
 * that was never edited: the finished clip from start to end, filling the canvas.
 */
export const untouchedPlan = (src: Source, frames: number, width: number, height: number, fps: number): Plan => {
  const no = (unsupported: string): Plan => ({ unsupported, clips: [], dim: {}, volume: 1 });
  if (src.width * height !== src.height * width) return no("clip has another shape than the canvas");
  // Rounding may ask for a frame more than there is. More than that is not this clip.
  if (frames / fps > (src.frames + 2) / src.fps) return no("clip is shorter than the export");
  const whole = { left: 0, top: 0, width, height, videoW: width, videoH: height, x: [0], y: [0] };
  return { unsupported: null, clips: [{ frames, trimBefore: 0, background: null, panels: [whole] }], dim: {}, volume: 1 };
};

export interface FastExportOptions {
  /** Same props the normal export gets. */
  props: any;
  /** The original video, or the finished clip when it was never edited. */
  sourcePath: string;
  serveUrl: string;
  outputLocation: string;
  browserExecutable?: string;
  gl: OpenGlRenderer | null;
  /** Parts of the clip to work on side by side. */
  slices: number;
  /** Speed and quality settings for the x264 encoder. */
  encoderArgs: string[];
  /** Earlier exports of this clip whose unchanged parts may be copied (full paths). */
  past: PastExport[];
  onProgress: (fraction: number) => void;
}

/** What a later export needs to know to copy parts of this one. Null = nothing can be. */
export type Made = Pick<PastExport, "frames" | "keyframes"> | null;

/** Reads the source's facts and turns away anything the browser treats specially. */
export const checkSource = (probe: any): string | null => {
  const v = probe.streams?.find((s: any) => s.codec_type === "video");
  const a = probe.streams?.find((s: any) => s.codec_type === "audio");
  if (!v || !a) return "source without picture or sound";
  if (v.pix_fmt !== "yuv420p") return `pixel format ${v.pix_fmt}`;
  if (v.color_range && !["tv", "unknown"].includes(v.color_range)) return "full-range source";
  for (const k of ["color_space", "color_transfer", "color_primaries"]) {
    if (v[k] && !["bt709", "unknown"].includes(v[k])) return `${k} ${v[k]}`;
  }
  // Without a label the browser guesses the colours from the size.
  if ((v.color_space ?? "unknown") === "unknown" && v.height < 720) return "small source without colour label";
  if (v.sample_aspect_ratio && !["1:1", "0:1", "N/A"].includes(v.sample_aspect_ratio)) return "stretched pixels";
  if (v.side_data_list?.some((s: any) => s.rotation)) return "rotated source";
  if (v.field_order && !["progressive", "unknown"].includes(v.field_order)) return "interlaced source";
  const fps = ratio(v.r_frame_rate);
  // The frame number <-> time sums below need evenly spaced frames.
  if (!(fps > 0) || Math.abs(ratio(v.avg_frame_rate) - fps) > fps * 1e-3) return "uneven frame rate";
  if (Math.abs(Number(v.start_time ?? 0)) > 0.25 / fps) return "picture starts late";
  if (Math.abs(Number(a.start_time ?? 0)) > 0.03) return "sound starts late";
  if (!(Number(v.nb_frames) > 0)) return "unknown length";
  return null;
};

const ratio = (r: string): number => {
  const [n, d] = String(r).split("/").map(Number);
  return n / (d || 1);
};

const probeFile = async (file: string): Promise<any> => {
  const { stdout } = await RenderInternals.callFf({
    bin: "ffprobe",
    args: ["-v", "error", "-show_streams", "-of", "json", file],
    indent: false,
    logLevel: "error",
    binariesDirectory: null,
    cancelSignal: undefined,
  });
  return JSON.parse(stdout);
};

/** Last look at the finished file: anything missing means the normal export has to do it. */
export const checkResult = (probe: any, frames: number, fps: number): string | null => {
  const v = probe.streams?.find((s: any) => s.codec_type === "video");
  const a = probe.streams?.find((s: any) => s.codec_type === "audio");
  if (!v || !a) return "result without picture or sound";
  if (Number(v.nb_frames) !== frames) return `result has ${v.nb_frames} frames instead of ${frames}`;
  if (Math.abs(Number(a.duration) - frames / fps) > 0.2) return `result has ${a.duration}s of sound`;
  return null;
};

const readSource = async (file: string): Promise<Source> => {
  const probe = await probeFile(file);
  const problem = checkSource(probe);
  if (problem) throw new Error(problem);
  const v = probe.streams.find((s: any) => s.codec_type === "video");
  return {
    path: file,
    width: v.width,
    height: v.height,
    fps: ratio(v.r_frame_rate),
    frames: Number(v.nb_frames),
  };
};

/** Where output frame `frame` starts, in samples. */
const samplesAt = (frame: number, fps: number) => Math.round((frame / fps) * SAMPLE_RATE);
const clip16 = (v: number) => Math.max(-32768, Math.min(32767, v));

/** The clips' own sound, cut to the sample and joined, plus the added sounds, as a WAV file. */
const writeAudio = async (
  res: Resources, src: Source, plan: Plan, fps: number, file: string, added: Promise<Int32Array> | null
) => {
  const from = Math.min(...plan.clips.map((c) => c.trimBefore)) / fps;
  const to = Math.max(...plan.clips.map((c) => c.trimBefore + c.frames)) / fps;
  if (to - from > MAX_SOURCE_SPAN_SEC) throw new Error("source too long");
  const raw = `${file}.src.wav`;
  await finished(res.ffmpeg([
    "-y", "-i", src.path, "-map", "0:a:0", "-vn", "-af",
    `aresample=${SAMPLE_RATE}:async=1:first_pts=0,atrim=start=${from.toFixed(6)}:end=${to.toFixed(6)},asetpts=PTS-STARTPTS`,
    "-ac", "2", "-ar", String(SAMPLE_RATE), "-c:a", "pcm_s16le", "-bitexact", raw,
  ]));
  const wav = await fs.promises.readFile(raw);
  const pcm = wav.subarray(wav.indexOf("data") + 8);
  const total = plan.clips.reduce((n, c) => n + c.frames, 0);
  const out = Buffer.alloc(44 + samplesAt(total, fps) * 4);
  let frame = 0;
  for (const c of plan.clips) {
    const start = samplesAt(frame, fps);
    const src0 = samplesAt(c.trimBefore, fps) - Math.round(from * SAMPLE_RATE);
    pcm.copy(out, 44 + start * 4, src0 * 4, (src0 + samplesAt(frame + c.frames, fps) - start) * 4);
    frame += c.frames;
  }
  if (plan.volume !== 1) {
    for (let i = 44; i < out.length; i += 2) {
      out.writeInt16LE(clip16(Math.round(out.readInt16LE(i) * plan.volume)), i);
    }
  }
  if (added) {
    const sum = await added;
    for (let i = 0; i < sum.length; i++) {
      if (sum[i]) out.writeInt16LE(clip16(out.readInt16LE(44 + i * 2) + sum[i]), 44 + i * 2);
    }
  }
  out.write("RIFF", 0);
  out.writeUInt32LE(out.length - 8, 4);
  out.write("WAVEfmt ", 8);
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20); // PCM
  out.writeUInt16LE(2, 22); // stereo
  out.writeUInt32LE(SAMPLE_RATE, 24);
  out.writeUInt32LE(SAMPLE_RATE * 4, 28);
  out.writeUInt16LE(4, 32);
  out.writeUInt16LE(16, 34);
  out.write("data", 36);
  out.writeUInt32LE(out.length - 44, 40);
  await fs.promises.writeFile(file, out);
};

// ------------------------------------------------------------------- text

// The functions below run inside the browser page.
declare const window: any;
declare const document: any;
declare const BroadcastChannel: any;

const mount = (props: string, frames: number, fps: number, width: number, height: number) => {
  window.remotion_setBundleMode({
    type: "composition",
    compositionName: "OverlaySheet",
    serializedResolvedPropsWithSchema: props,
    compositionDurationInFrames: frames,
    compositionFps: fps,
    compositionHeight: height,
    compositionWidth: width,
    compositionDefaultCodec: null,
    compositionDefaultOutName: null,
    compositionDefaultVideoImageFormat: null,
    compositionDefaultPixelFormat: null,
    compositionDefaultProResProfile: null,
    compositionDefaultSampleRate: null,
  });
};

/**
 * For the tab that only plays sound. Remotion waits for the screen's next refresh
 * (60 a second) at every frame. Nothing is drawn there, so this runs what waits at
 * once instead. Not for the tab that takes pictures: those need the real wait.
 */
export const skipScreenWaits = () => {
  const next = new MessageChannel();
  const waiting = new Map<number, (now: number) => void>();
  let ids = 0;
  next.port1.onmessage = ({ data: id }) => {
    const callback = waiting.get(id);
    waiting.delete(id);
    callback?.(performance.now());
  };
  window.requestAnimationFrame = (callback: (now: number) => void) => {
    waiting.set(++ids, callback);
    next.port2.postMessage(ids);
    return ids;
  };
  window.cancelAnimationFrame = (id: number) => void waiting.delete(id);
};

/** Shows frame `f` of sheet `sheetId` and waits until it is fully drawn. */
const show = async (f: number, sheetId: number) => {
  const ready = async (drawn?: string) => {
    do {
      await new Promise<void>((r) => {
        const c = new MessageChannel();
        c.port1.onmessage = () => r();
        c.port2.postMessage(0);
      });
      if (window.remotion_cancelledError) throw new Error(window.remotion_cancelledError);
    } while (window.remotion_renderReady !== true || (drawn && window.drawnSheet !== drawn));
  };
  await ready();
  window.remotion_setFrame(f, "OverlaySheet", 1);
  await ready(`${sheetId}:${f}`);
  await document.fonts.ready;
};

/**
 * Looks at the sheet on screen: at which output frames does each text layer differ
 * from the frame before, and which strip of the canvas does it touch? All text is
 * inline-styled HTML, so equal HTML = equal picture.
 */
const inspect = async () => {
  const layers: Array<{ frames: number[]; prints: string[]; top: number; bottom: number }> = [];
  let blends = false;
  for (const el of document.querySelectorAll("[data-frame] [data-layer]")) {
    const index = Number(el.dataset.layer);
    const layer = (layers[index] ??= { frames: [], prints: [], top: 1e9, bottom: -1e9 });
    const html: string = el.innerHTML;
    if (html === window.lastHtml[index]) continue;
    window.lastHtml[index] = html;
    const tile = el.closest("[data-frame]");
    layer.frames.push(Number(tile.dataset.frame));
    const digest = await window.crypto.subtle.digest("SHA-256", new window.TextEncoder().encode(html));
    layer.prints.push(Array.from(new Uint8Array(digest).subarray(0, 12), (b) => b.toString(16)).join("."));
    blends ||= /mix-blend-mode|backdrop-filter|<canvas|<video/.test(html);
    // Shadows, glows and outlines paint outside the letters' boxes.
    let pad = 24;
    for (const m of html.matchAll(/(?:shadow|filter|stroke)[^;]*;/g)) {
      for (const n of m[0].matchAll(/([\d.]+)px/g)) pad = Math.max(pad, 3 * parseFloat(n[1]));
    }
    const origin = tile.getBoundingClientRect().top;
    for (const part of el.querySelectorAll("*")) {
      if (part.tagName === "STYLE") continue;
      const css = window.getComputedStyle(part);
      const paints =
        [...part.childNodes].some((n: any) => n.nodeType === 3 && n.textContent.trim()) ||
        !/^(transparent|rgba\(.*, 0\))$/.test(css.backgroundColor) ||
        css.backgroundImage !== "none" ||
        css.borderStyle !== "none" ||
        /^(img|svg)$/i.test(part.tagName);
      if (!paints) continue;
      const r = part.getBoundingClientRect();
      if (!r.width || !r.height) continue;
      // Tall glyphs (emoji above all) stick out of their line; r is after scaling.
      const reach = pad + 0.5 * parseFloat(css.fontSize) * (r.height / (part.offsetHeight || r.height));
      layer.top = Math.min(layer.top, r.top - origin - reach);
      layer.bottom = Math.max(layer.bottom, r.bottom - origin + reach);
    }
  }
  return { layers, blends };
};

/** `margin`: how much more of the canvas to photograph than where the text was found, in px. */
type DrawText = (from: number, to: number, margin: number) => Promise<TextLayer[]>;
interface TextDrawer {
  draw: DrawText;
  /** Only finds out what the text of output frames [from, to) is, without drawing it. */
  look: (from: number, to: number) => Promise<unknown>;
  /** `[layer][frame]`: fingerprint of the text, of every frame drawn or looked at so far. */
  prints: string[][];
}

/** Sounds are fetched for this many frames at a time. */
const SOUND_FRAMES = 60;

/** What the added sounds play at output frames [from, to), as base64 of 16-bit stereo. */
const listen = async (from: number, to: number, sheetId: number) => {
  const heard: Array<{ frame: number; samples: string }> = [];
  for (let f = from; f < to; f++) {
    await window.showFrame(f, sheetId);
    for (const a of window.remotion_collectAssets()) {
      // Remotion plays what it can't decode in another way, which has no samples to take.
      if (a.type !== "inline-audio" || a.toneFrequency !== 1) throw new Error("sound the browser can't decode");
      const bytes = new Uint8Array(new Int16Array(a.audio).buffer);
      let text = "";
      for (const b of bytes) text += String.fromCharCode(b);
      heard.push({ frame: a.frame, samples: window.btoa(text) });
    }
  }
  return heard;
};

/** Puts one output frame's worth of a sound into the sum of all of them. */
export const mixIn = (sum: Int32Array, samples: Int16Array, frame: number, fps: number): void => {
  const at = samplesAt(frame, fps) * 2;
  const end = Math.min(sum.length, samplesAt(frame + 1, fps) * 2, at + samples.length);
  for (let i = at; i < end; i++) sum[i] += samples[i - at];
};

/**
 * Starts the browser side. `text` finds the distinct pictures of the text (and
 * image overlays) in output frames [from, to) and photographs them. `addedSound` has
 * Remotion's own <Audio> play the added music and sounds, just like in the normal
 * export, so that trims, loops, fades and decoding can't differ from it.
 */
const openPages = async (
  res: Resources, browser: any, o: FastExportOptions, props: any, total: number
): Promise<{ text: TextDrawer; addedSound: (heard: () => void) => Promise<Int32Array> }> => {
  const { width, height, fps } = o.props;
  const server = await RenderInternals.prepareServer({
    webpackConfigOrServeUrl: o.serveUrl,
    port: null,
    remotionRoot: path.dirname(o.serveUrl),
    offthreadVideoThreads: 1,
    logLevel: "error",
    indent: false,
    offthreadVideoCacheSizeInBytes: null,
    binariesDirectory: null,
    forceIPv4: false,
    sampleRate: SAMPLE_RATE,
  });
  res.add(() => server.closeServer(true));

  const openTab = async (sound: boolean) => {
    const page = await browser.newPage({
      context: () => null, logLevel: "error", indent: false, pageIndex: 0, onBrowserLog: null, onLog: () => {},
    });
    await page.setViewport({ width, height, deviceScaleFactor: 1 });
    // tsx (npm run dev) wraps functions in a helper the page doesn't have.
    await page.evaluateOnNewDocument("window.__name = (f) => f");
    await page.evaluateOnNewDocument(
      (input: string, sound: boolean) => {
        Object.assign(window, {
          remotion_puppeteerTimeout: 30000,
          remotion_isMainTab: sound, // the one that decodes media
          remotion_mediaCacheSizeInBytes: null,
          remotion_initialMemoryAvailable: 1e9,
          remotion_sampleRate: 48000,
          remotion_inputProps: input,
          remotion_initialFrame: 0,
          remotion_attempt: 1,
          remotion_proxyPort: 0,
          remotion_audioEnabled: sound,
          remotion_videoEnabled: true,
          remotion_logLevel: "error",
          remotion_broadcastChannel: new BroadcastChannel("remotion-video-frame-extraction"),
          process: { env: { NODE_ENV: "production" } },
        });
      },
      JSON.stringify(props),
      sound
    );
    if (sound) await page.evaluateOnNewDocument(skipScreenWaits);
    await page.goto({ url: `http://localhost:${server.offthreadPort}`, timeout: 30000, options: {} });
    await page.evaluate("document.body.style.background = 'transparent'");
    return page;
  };

  let sheets = 0;
  /** Gives OverlaySheet new props; returns the id to show() it by. */
  const mountSheet = async (page: any, more: object): Promise<number> => {
    const sheetId = ++sheets;
    await page.evaluate(mount, JSON.stringify({ ...props, ...more, sheetId }), total, fps, width, height);
    return sheetId;
  };

  const openDrawing = async () => {
    const page = await openTab(false);
    const client = page._client();
    await client.send("Target.activateTarget", { targetId: page.target()._targetId });
    await client.send("Emulation.setDefaultBackgroundColorOverride", { color: { r: 0, g: 0, b: 0, a: 0 } });
    return { page, client };
  };

  type Tab = Awaited<ReturnType<typeof openDrawing>>;
  const prints: string[][] = [];
  // Pass 1, no screenshots: when does the text change, and where is it? Many
  // frames at a time, because each new sheet costs a browser repaint.
  const look = async (tab: Tab, from: number, to: number) => {
    const { page } = tab;
    const all = Array.from({ length: to - from }, (_, i) => from + i);
    const sheetId = await mountSheet(page, { sheet: { frames: all, perSheet: LOOK, top: 0, height } });
    await page.evaluate("window.lastHtml = []");
    const found: Array<Awaited<ReturnType<typeof inspect>>> = [];
    for (let i = 0; i * LOOK < all.length; i++) {
      await page.evaluate(show, i, sheetId);
      found.push(await page.evaluate(inspect));
    }
    if (found.some((q) => q.blends)) throw new Error("text that blends with the footage");
    for (const q of found) {
      for (const [layer, { frames, prints: seen }] of q.layers.entries()) {
        // The same until the next change; the first frame always counts as one.
        frames.forEach((f, i) => (prints[layer] ??= new Array(total)).fill(seen[i], f, to));
      }
    }
    return found;
  };

  const draw = async (tab: Tab, from: number, to: number, margin: number): Promise<TextLayer[]> => {
    const { page, client } = tab;
    const found = await look(tab, from, to);
    // Pass 2: photograph each layer's strip, as many as fit the canvas per shot.
    const layers: TextLayer[] = [];
    for (let layer = 0; layer < found[0].layers.length; layer++) {
      const parts = found.map((q) => q.layers[layer]);
      const frames = parts.flatMap((q) => q.frames);
      let top = Math.max(0, 2 * Math.floor(Math.min(...parts.map((q) => q.top)) / 2));
      let bottom = Math.min(height, 2 * Math.ceil(Math.max(...parts.map((q) => q.bottom)) / 2));
      if (bottom <= top) continue; // nothing to see
      [top, bottom] = [Math.max(0, top - margin), Math.min(height, bottom + margin)];
      const strip = bottom - top;
      const perSheet = Math.floor(height / strip);
      const sheets: Uint8Array[] = [];
      const sheetId = await mountSheet(page, { sheet: { frames, perSheet, top, height: strip, layer } });
      for (let i = 0; i * perSheet < frames.length; i++) {
        await page.evaluate(show, i, sheetId);
        const { value } = await client.send("Page.captureScreenshot", {
          format: "png",
          captureBeyondViewport: false,
          optimizeForSpeed: true,
          fromSurface: true,
          clip: { x: 0, y: 0, width, height: perSheet * strip, scale: 1 },
        });
        sheets.push(Buffer.from(value.data, "base64"));
      }
      layers.push({ layer, frames, top, height: strip, perSheet, sheets });
    }
    return layers;
  };

  /** Calls `heard` now and then, as a sign that it is not stuck. */
  const addedSound = async (heard: () => void) => {
    const page = await openTab(true);
    const sheetId = await mountSheet(page, { soundOnly: true });
    await page.evaluate(`window.showFrame = ${show}`);
    const sum = new Int32Array(samplesAt(total, fps) * 2);
    for (let f = 0; f < total; f += SOUND_FRAMES) {
      for (const { frame, samples } of await page.evaluate(listen, f, Math.min(total, f + SOUND_FRAMES), sheetId)) {
        const bytes = Uint8Array.from(Buffer.from(samples, "base64"));
        mixIn(sum, new Int16Array(bytes.buffer), frame, fps);
      }
      heard();
    }
    return sum;
  };

  // One tab for all drawing: more would share the same Chrome thread anyway.
  const tab = await openDrawing();
  // Words are placed by measuring them, and the first sheet would do that before
  // the fonts are in. So load them with a sheet without any text.
  await tab.page.evaluate(show, 0, await mountSheet(tab.page, { sheet: { frames: [], perSheet: 1, top: 0, height } }));
  let last: Promise<unknown> = Promise.resolve();
  const inTurn = <T>(work: () => Promise<T>): Promise<T> => {
    const drawing = last.then(work);
    last = drawing;
    drawing.catch(() => {}); // seen by whoever needs these pictures
    return drawing;
  };
  const text: TextDrawer = {
    prints,
    look: (from, to) => inTurn(() => look(tab, from, to)),
    draw: (from, to, margin) => inTurn(() => draw(tab, from, to, margin)),
  };
  return { text, addedSound };
};

// ----------------------------------------------------------------- export

/** Pictures in a file, in playing order: when they start, and what they are made of. */
const readPackets = async (file: string) => {
  const { stdout } = await RenderInternals.callFf({
    bin: "ffprobe",
    args: ["-v", "error", "-select_streams", "v:0", "-show_packets", "-show_data_hash", "MD5",
      "-show_entries", "packet=pts,flags,data_hash", "-of", "json", file],
    indent: false,
    logLevel: "error",
    binariesDirectory: null,
    cancelSignal: undefined,
    options: { maxBuffer: 1e9 },
  });
  const packets: Array<{ pts: number; flags: string; data_hash: string }> = JSON.parse(stdout).packets;
  return packets.sort((a, b) => a.pts - b.pts);
};

/** A joined file must have every picture on time, and the copied ones to the last byte. */
export const checkJoin = (
  now: Array<{ pts: number; data_hash: string }>, before: Array<{ data_hash: string }>, pieces: Piece[], fps: number
): string | null => {
  const late = now.findIndex((p, i) => Math.abs(p.pts - now[0].pts - (i * 90000) / fps) > 2);
  if (late >= 0) return `picture ${late} is not on time`;
  for (const p of pieces) {
    if (p.old === undefined) continue;
    for (let i = 0; i < p.to - p.from; i++) {
      if (now[p.from + i]?.data_hash !== before[p.old + i]?.data_hash) return `picture ${p.from + i} is not the copied one`;
    }
  }
  return null;
};

/** Writes the finished MP4, or throws; then nothing usable is left behind. */
export async function fastExport(o: FastExportOptions): Promise<Made> {
  const res = new Resources();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openshorts-render-"));
  let lastMove = Date.now();
  let watchdog: NodeJS.Timeout | undefined;
  const stalled = new Promise<never>((_, reject) => {
    watchdog = setInterval(() => {
      if (Date.now() - lastMove > STALL_MS) reject(new Error("no progress for a minute"));
    }, 1000);
  });
  const move = (fraction: number) => {
    lastMove = Date.now();
    o.onProgress(fraction);
  };
  try {
    return await Promise.race([run(res, o, tmp, move), stalled]);
  } catch (err) {
    await res.close();
    fs.rmSync(o.outputLocation, { force: true });
    throw err;
  } finally {
    clearInterval(watchdog);
    await res.close();
    // Leftovers in the temp folder must not turn a finished export into a failed one.
    await fs.promises.rm(tmp, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  }
}

const run = async (res: Resources, o: FastExportOptions, tmp: string, move: (fraction: number) => void): Promise<Made> => {
  const started = Date.now();
  const { width: W, height: H, fps } = o.props;
  const src = await readSource(o.sourcePath);
  const framing = o.props.framing;
  // Without edits the finished clip has to fill the canvas as it is.
  const wanted = framing?.source ?? { width: W, height: H, fps: src.fps };
  if (Math.abs(src.width / src.height / (wanted.width / wanted.height) - 1) > 0.005) {
    throw new Error("source has another shape than the project says");
  }
  if (Math.abs(src.fps / wanted.fps - 1) > 1e-3) throw new Error("source has another frame rate than the project says");

  const browser: any = await openBrowser("chrome", {
    browserExecutable: o.browserExecutable,
    chromiumOptions: o.gl ? { gl: o.gl } : undefined,
  });
  res.add(() => browser.close({ silent: true }));
  const composition = await selectComposition({
    serveUrl: o.serveUrl,
    id: "OverlaySheet",
    inputProps: o.props,
    puppeteerInstance: browser,
  });
  const total = composition.durationInFrames;
  const { plan: footage, ...props } = composition.props as { plan: Plan };
  const plan = framing ? footage : untouchedPlan(src, total, W, H, fps);
  if (plan.unsupported) throw new Error(plan.unsupported);
  for (const p of plan.clips.flatMap((c) => c.panels)) {
    if (p.width < 2 || p.height < 2) throw new Error("tiny panel");
  }

  // The clip is cut into slices that are worked on side by side: that is what
  // keeps every core busy. Each has its own decoders and encoder, and they are
  // joined without re-encoding, like the slices of the normal export. No more
  // slices than needed: each may have to decode seconds of source it doesn't show.
  const panels = Math.max(...plan.clips.map((c) => c.panels.length));
  const count = Math.max(1, Math.min(o.slices, Math.floor(total / MIN_SLICE_FRAMES), Math.floor(MAX_DECODERS / panels)));
  const { text, addedSound } = await openPages(res, browser, o, props, total);
  const canCompare = comparable(o.props, plan);
  const fingerprint = () =>
    frameFingerprints(plan, plan.clips.map((c) => footageWindows(src, c, fps)), text.prints);

  let pieces: Piece[] = [{ from: 0, to: total }];
  let frames: string[] | null = null;
  let from: PastExport | undefined;
  if (canCompare && o.past.length) {
    await text.look(0, total);
    move(0);
    frames = fingerprint();
    let least = total * MAX_REDO;
    for (const past of o.past) {
      const plan = planPieces(past, frames);
      const redo = newFrames(plan);
      if (redo > least) continue;
      [least, pieces, from] = [redo, plan, past];
    }
  }
  const fresh = pieces.filter((p) => p.old === undefined);
  const redo = newFrames(fresh);
  const slices = pieces.flatMap((p) => {
    const length = p.to - p.from;
    const parts = p.old !== undefined
      ? 1
      : Math.max(1, Math.min(Math.round((length / redo) * count), Math.floor(length / MIN_SLICE_FRAMES)));
    return Array.from({ length: parts }, (_, i) => ({
      from: p.from + Math.round((length * i) / parts),
      to: p.from + Math.round((length * (i + 1)) / parts),
      old: p.old,
    }));
  }).map((s, i) => ({ ...s, file: path.join(tmp, `${i}.ts`) }));
  let done = 0;
  const tick = () => move(++done / redo);
  // The sound can be all there is to do; that is not standing still.
  const heard = () => move(redo ? done / redo : 0);
  const audio = path.join(tmp, "audio.wav");
  const hasSounds = framing?.music || framing?.audio?.length;
  const waiting = slices.filter((s) => s.old === undefined);
  const drawSlices = async () => {
    for (let s = waiting.shift(); s; s = waiting.shift()) {
      await runSlice(
        res,
        { ...s, src, plan, width: W, height: H, fps, threads: threadsEach(count), encoderArgs: o.encoderArgs },
        text.draw,
        tick
      );
    }
  };
  await Promise.all([
    writeAudio(res, src, plan, fps, audio, hasSounds ? addedSound(heard) : null),
    ...Array.from({ length: count }, drawSlices),
    ...slices.filter((s) => s.old !== undefined).map((s) =>
      // Starts at a picture that needs no other; a quarter frame late so rounding can't pick the one before.
      finished(res.ffmpeg([
        "-y", "-ss", ((s.old! + 0.25) / fps).toFixed(6), "-i", from!.file,
        "-map", "0:v:0", "-c", "copy", "-frames:v", String(s.to - s.from), "-f", "mpegts", s.file,
      ]))
    ),
  ]);

  const list = path.join(tmp, "list.txt");
  fs.writeFileSync(
    list,
    slices.map((p) => `file '${path.basename(p.file)}'\nduration ${((p.to - p.from) / fps).toFixed(6)}\n`).join("")
  );
  await finished(res.ffmpeg([
    "-y", "-f", "concat", "-i", list, "-i", audio, "-map", "0:v", "-map", "1:a",
    "-c:v", "copy", "-video_track_timescale", "90000",
    "-c:a", "libfdk_aac", "-b:a", "320k", "-cutoff", "18000",
    "-movflags", "+faststart", "-f", "mp4", o.outputLocation,
  ]));
  const problem = checkResult(await probeFile(o.outputLocation), total, fps);
  if (problem) throw new Error(problem);
  const packets = await readPackets(o.outputLocation);
  if (from) {
    const wrong = checkJoin(packets, await readPackets(from.file), pieces, fps);
    if (wrong) throw new Error(wrong);
  }
  console.log(
    `${LOG} ${redo} of ${total} frames made in ${fresh.length === 1 ? "" : `${fresh.length} places, `}${count} slices: ` +
      `${((Date.now() - started) / 1000).toFixed(1)}s`
  );
  if (!canCompare) return null;
  return {
    frames: frames ?? fingerprint(),
    keyframes: packets.flatMap((p, i) => (p.flags.startsWith("K") ? [i] : [])),
  };
};

/** What a slice's thread starts from. Under tsx (npm run dev) that needs a small step in between. */
export const sliceWorker = new URL(
  import.meta.url.endsWith(".ts") ? "./fast-slice.dev.mjs" : "./fast-slice.js", import.meta.url
);

/** Runs one slice on its own thread (fast-slice.ts) until its file is written. */
const runSlice = (res: Resources, job: SliceJob, drawText: DrawText, tick: () => void): Promise<void> => {
  const worker = new Worker(sliceWorker, { workerData: job });
  const send = (m: ToSlice) => worker.postMessage(m);
  const exited = new Promise<void>((resolve) => worker.once("exit", () => resolve()));
  res.add(async () => {
    send({ type: "stop" });
    const timer = setTimeout(() => void worker.terminate(), 3000);
    await exited;
    clearTimeout(timer);
  });
  return new Promise<void>((resolve, reject) => {
    worker.on("message", (m: FromSlice) => {
      if (m.type === "frame") tick();
      else drawText(m.from, m.to, m.margin).then((layers) => send({ type: "text", id: m.id, layers }), reject);
    });
    worker.once("error", reject);
    worker.once("exit", (code) => (code === 0 ? resolve() : reject(new Error(`slice stopped with code ${code}`))));
  });
};
