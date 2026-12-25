import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ChildProcess } from "node:child_process";
import type { Readable } from "node:stream";
import {
  openBrowser,
  RenderInternals,
  selectComposition,
  type OpenGlRenderer,
} from "@remotion/renderer";
import {
  addText,
  blurredBackdrop,
  pasteWindow,
  fillBlack,
  darken,
  frameBytes,
  textPicture,
  type TextPicture,
} from "./pixels.js";

/**
 * Fast export: the normal export screenshots a browser for every single frame,
 * which is nearly all of the waiting. Here the browser only draws the text
 * (captions, hook, text boxes) and only once per distinct picture of it; ffmpeg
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
/** Text is drawn in stretches of this many frames, a little ahead of the footage. */
const TEXT_FRAMES = 120;
/** Slices shorter than this don't win back what starting one costs. */
const MIN_SLICE_FRAMES = 60;
/** Decoders at work at once (one per panel per slice): each holds ~20 frames. */
const MAX_DECODERS = 8;
/** Threads for each slice's decoder and encoder. */
const threadsEach = (slices: number) => Math.max(1, Math.ceil(os.availableParallelism() / slices));
/** Frames whose text is laid out at once when looking for changes. */
const LOOK = 30;

/** Framing fields this file knows about. A new one means: use the normal export. */
const KNOWN_FRAMING = new Set([
  "version", "source", "faceTracks", "clips", "segments", "clipInFrame", "clipOutFrame",
  "captionsOriginFrame", "cuts", "subtitles", "textOverlays", "music", "transitions",
  "broll", "overlays", "audio", "sourceVolume",
]);
const KNOWN_TRANSITIONS = new Set(["fadeIn", "fadeOut", "cutCrossfade", "cutStyle"]);
const KNOWN_LAYOUTS = new Set(["fill", "fit", "split", "three", "four", "screenshare", "gameplay"]);

/* eslint-disable @typescript-eslint/no-explicit-any */
/** null = this export may take the fast path; otherwise the reason it can't. */
export const whyNotFast = (p: any): string | null => {
  const f = p?.framing;
  if (process.env.RENDER_FAST_EXPORT === "0") return "switched off";
  if (!f || !p.sourceVideoUrl) return "no framing";
  const unknown =
    Object.keys(f).find((k) => !KNOWN_FRAMING.has(k)) ??
    Object.keys(f.transitions ?? {}).find((k) => !KNOWN_TRANSITIONS.has(k));
  if (unknown) return `unknown setting ${unknown}`;
  if (p.effects?.segments?.length) return "video effects";
  if (f.broll?.length || f.overlays?.length) return "b-roll or image overlays";
  if (f.music || f.audio?.length) return "added music or sounds";
  if (f.transitions?.cutCrossfade && f.transitions.cutStyle === "zoom") return "zoom cuts";
  if (Math.abs(p.width / p.height - 9 / 16) >= 0.01) return "not 9:16";
  if (p.width % 2 || p.height % 2) return "odd canvas size";
  const layout = [...(f.clips ?? []), ...(f.segments ?? [])].find((c) => !KNOWN_LAYOUTS.has(c.layout));
  if (layout) return `layout ${layout.layout}`;
  // Its colours depend on the footage underneath.
  if (p.subtitles?.style?.template === "blend-difference") return "blend caption style";
  return null;
};

interface Source {
  path: string;
  width: number;
  height: number;
  fps: number;
  frames: number;
}

/** Shape of footagePlan()'s answer (remotion/src/lib/footagePlan.ts). */
interface Panel {
  left: number;
  top: number;
  width: number;
  height: number;
  videoW: number;
  videoH: number;
  x: number[];
  y: number[];
}
interface PlanClip {
  frames: number;
  trimBefore: number;
  background: { left: number; top: number; width: number; height: number } | null;
  panels: Panel[];
}
interface Plan {
  unsupported: string | null;
  clips: PlanClip[];
  dim: Record<number, number>;
  volume: number;
}

export interface FastExportOptions {
  /** Same props the normal export gets. */
  props: any;
  sourcePath: string;
  serveUrl: string;
  outputLocation: string;
  browserExecutable?: string;
  gl: OpenGlRenderer | null;
  /** Parts of the clip to work on side by side. */
  slices: number;
  /** Speed and quality settings for the x264 encoder. */
  encoderArgs: string[];
  onProgress: (fraction: number) => void;
}

/** Everything that must be stopped when an export ends or fails. */
class Resources {
  private procs = new Set<ChildProcess>();
  private closers: Array<() => unknown> = [];
  closed = false;

  add(close: () => unknown) {
    if (this.closed) void Promise.resolve(close()).catch(() => {});
    else this.closers.push(close);
  }

  ffmpeg(args: string[]): ChildProcess {
    if (this.closed) throw new Error("export already stopped");
    const proc = RenderInternals.callFf({
      bin: "ffmpeg",
      args: ["-hide_banner", "-v", "error", ...args],
      indent: false,
      logLevel: "error",
      binariesDirectory: null,
      cancelSignal: undefined,
      options: { buffer: false }, // we read the output as it comes
    });
    proc.catch(() => {}); // failures are reported by finished()
    this.procs.add(proc);
    proc.once("close", () => this.procs.delete(proc));
    proc.stdin?.on("error", () => {}); // reported through the exit code
    return proc;
  }

  async close() {
    this.closed = true;
    for (const p of this.procs) p.kill("SIGKILL");
    await Promise.allSettled(this.closers.map(async (c) => c()));
  }
}

/** Resolves when ffmpeg succeeds, rejects with its own words when it doesn't. */
const finished = (proc: ChildProcess): Promise<void> => {
  let err = "";
  proc.stderr?.on("data", (d) => (err = (err + d).slice(-2000)));
  const done = new Promise<void>((resolve, reject) => {
    proc.once("error", reject);
    proc.once("close", (code) =>
      code === 0 ? resolve() : reject(new Error(`ffmpeg exited ${code}: ${err.trim()}`))
    );
  });
  done.catch(() => {}); // may fail before anyone awaits it
  return done;
};

/** Cuts a stream into pieces of `size` bytes. Each piece reuses one buffer. */
async function* pieces(stream: Readable, size: number): AsyncGenerator<Buffer> {
  const buf = Buffer.allocUnsafe(size);
  let have = 0;
  for await (const chunk of stream as AsyncIterable<Buffer>) {
    let from = 0;
    while (from < chunk.length) {
      const n = Math.min(size - have, chunk.length - from);
      chunk.copy(buf, have, from, from + n);
      have += n;
      from += n;
      if (have === size) {
        yield buf;
        have = 0;
      }
    }
  }
}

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

const readSource = async (file: string): Promise<Source> => {
  const { stdout } = await RenderInternals.callFf({
    bin: "ffprobe",
    args: ["-v", "error", "-show_streams", "-of", "json", file],
    indent: false,
    logLevel: "error",
    binariesDirectory: null,
    cancelSignal: undefined,
  });
  const probe = JSON.parse(stdout);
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

// ---------------------------------------------------------------- footage

/** Limited-range BT.709 in; the full-range BT.601 the normal export produces out. */
const TO_JPEG_COLOURS =
  "in_color_matrix=bt709:in_range=tv:out_color_matrix=bt601:out_range=pc";
const even = (n: number) => 2 * Math.round(n / 2);

/** Source frames from `first` on, through a filter chain, as raw pictures. */
const decode = (res: Resources, src: Source, first: number, filters: string, w: number, h: number) => {
  // Half a frame early so rounding can't skip the frame we want.
  const from = Math.max(0, (first - 0.5) / src.fps);
  const proc = res.ffmpeg([
    "-threads", "2", "-ss", from.toFixed(6), "-i", src.path, "-map", "0:v:0", "-an",
    "-vf", filters, "-fps_mode", "passthrough",
    "-c:v", "rawvideo", "-pix_fmt", "yuvj420p", "-f", "image2pipe", "-",
  ]);
  const done = finished(proc);
  const it = pieces(proc.stdout!, frameBytes(w, h));
  let at = first - 1;
  let current: Buffer | null = null;
  return {
    /** The picture of source frame `index` (indexes only ever go up). */
    async frame(index: number): Promise<Buffer> {
      while (at < index) {
        const { value, done: ended } = await it.next();
        if (ended) {
          await done;
          throw new Error(`source ended at frame ${at}, needed ${index}`);
        }
        current = value;
        at++;
      }
      return current!;
    },
    stop: () => void proc.kill("SIGKILL"),
  };
};

type Painter = { paint: (out: Buffer, f: number) => Promise<void>; stop: () => void };
type Box = NonNullable<PlanClip["background"]>;

/** Draws one panel of a clip: a (moving) window onto the enlarged video. */
const panelPainter = (
  res: Resources, src: Source, panel: Panel, background: Box | null, sourceFrame: (f: number) => number, first: number, W: number, H: number
): Painter => {
  const w = even(panel.width), h = even(panel.height);
  const left = even(panel.left), top = even(panel.top);
  const still = panel.x.every((v) => v === panel.x[0]) && panel.y.every((v) => v === panel.y[0]);
  // Enlarge only the part of the source this panel ever shows.
  const sx = panel.videoW / src.width, sy = panel.videoH / src.height;
  const x0 = Math.min(...panel.x), x1 = Math.max(...panel.x) + w;
  const y0 = Math.min(...panel.y), y1 = Math.max(...panel.y) + h;
  const cx = Math.max(0, 2 * Math.floor(x0 / sx / 2) - 2), cy = Math.max(0, 2 * Math.floor(y0 / sy / 2) - 2);
  const cw = Math.min(src.width - cx, 2 * Math.ceil((x1 / sx - cx) / 2) + 2);
  const ch = Math.min(src.height - cy, 2 * Math.ceil((y1 / sy - cy) / 2) + 2);
  const bw = Math.max(w, even(cw * sx)), bh = Math.max(h, even(ch * sy));
  const dec = decode(
    res, src, sourceFrame(first),
    `crop=${cw}:${ch}:${cx}:${cy},scale=${bw}:${bh}:flags=bilinear:${TO_JPEG_COLOURS}`, bw, bh
  );
  const at = (v: number, max: number) => {
    const c = Math.min(max, Math.max(0, v));
    // A still shot stays sharpest on whole pixels; a moving one needs the
    // fractions or a slow pan visibly steps.
    return still ? Math.round(c) : c;
  };
  // The backdrop is made from the panel's own picture: no second decoder.
  const backdrop = background && blurredBackdrop(W, H, background, bw, bh, top, top + h);
  return {
    stop: dec.stop,
    async paint(out, f) {
      const pic = await dec.frame(sourceFrame(f));
      backdrop?.(out, pic);
      const i = Math.min(f, panel.x.length - 1);
      pasteWindow(
        out, W, H, left, top, w, h, pic, bw, bh,
        at(panel.x[i] - cx * sx, bw - w), at(panel.y[i] - cy * sy, bh - h)
      );
    },
  };
};

const clipPainters = (res: Resources, src: Source, clip: PlanClip, first: number, fps: number, W: number, H: number): Painter[] => {
  // The browser shows the last source frame at or before each output frame's time.
  const sourceFrame = (f: number) =>
    Math.min(src.frames - 1, Math.floor(((clip.trimBefore + f) / fps) * src.fps + 0.01));
  return clip.panels.map((p) => panelPainter(res, src, p, clip.background, sourceFrame, first, W, H));
};

/** The clips' own sound, cut to the sample and joined, as a WAV file. */
const writeAudio = async (res: Resources, src: Source, plan: Plan, fps: number, file: string) => {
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
  const samplesAt = (frames: number) => Math.round((frames / fps) * SAMPLE_RATE);
  const total = plan.clips.reduce((n, c) => n + c.frames, 0);
  const out = Buffer.alloc(44 + samplesAt(total) * 4);
  let frame = 0;
  for (const c of plan.clips) {
    const start = samplesAt(frame);
    const src0 = samplesAt(c.trimBefore) - Math.round(from * SAMPLE_RATE);
    pcm.copy(out, 44 + start * 4, src0 * 4, (src0 + samplesAt(frame + c.frames) - start) * 4);
    frame += c.frames;
  }
  if (plan.volume !== 1) {
    for (let i = 44; i < out.length; i += 2) {
      out.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(out.readInt16LE(i) * plan.volume))), i);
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

const mount = (id: string, props: string, frames: number, fps: number, width: number, height: number) => {
  window.remotion_setBundleMode({
    type: "composition",
    compositionName: id,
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

/** Shows frame `f` of the composition and waits until it is fully drawn. */
const show = async (f: number, id: string) => {
  const ready = async () => {
    do {
      await new Promise<void>((r) => {
        const c = new MessageChannel();
        c.port1.onmessage = () => r();
        c.port2.postMessage(0);
      });
      if (window.remotion_cancelledError) throw new Error(window.remotion_cancelledError);
    } while (window.remotion_renderReady !== true);
  };
  await ready();
  window.remotion_setFrame(f, id, 1);
  await ready();
  await document.fonts.ready;
};

/**
 * Looks at the sheet on screen: at which output frames is the text different from
 * the frame before, and which strips of the canvas does it touch? All text is
 * inline-styled HTML, so equal HTML = equal picture.
 */
const inspect = () => {
  const frames: number[] = [];
  const spans = new Set<string>(); // as text, because most repeat
  let blends = false;
  for (const tile of document.querySelectorAll("[data-frame]")) {
    const html: string = tile.innerHTML;
    if (html === window.lastHtml) continue;
    window.lastHtml = html;
    frames.push(Number(tile.dataset.frame));
    blends ||= /mix-blend-mode|backdrop-filter|<canvas|<video/.test(html);
    // Shadows, glows and outlines paint outside the letters' boxes.
    let pad = 24;
    for (const m of html.matchAll(/(?:shadow|filter|stroke)[^;]*;/g)) {
      for (const n of m[0].matchAll(/([\d.]+)px/g)) pad = Math.max(pad, 3 * parseFloat(n[1]));
    }
    const origin = tile.getBoundingClientRect().top;
    for (const el of tile.querySelectorAll("*")) {
      if (el.tagName === "STYLE") continue;
      const css = window.getComputedStyle(el);
      const paints =
        [...el.childNodes].some((n: any) => n.nodeType === 3 && n.textContent.trim()) ||
        !/^(transparent|rgba\(.*, 0\))$/.test(css.backgroundColor) ||
        css.backgroundImage !== "none" ||
        css.borderStyle !== "none" ||
        /^(img|svg)$/i.test(el.tagName);
      if (!paints) continue;
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height) continue;
      spans.add(`${Math.floor(r.top - origin - pad)} ${Math.ceil(r.bottom - origin + pad)}`);
    }
  }
  return { frames, spans: [...spans], blends };
};

/** Joins spans of rows that (nearly) touch, on even rows inside the canvas. */
export const mergeSpans = (spans: Array<[number, number]>, height: number): Array<{ top: number; height: number }> => {
  const bands: Array<[number, number]> = [];
  for (const [from, to] of spans.sort((a, b) => a[0] - b[0])) {
    const top = Math.max(0, 2 * Math.floor(from / 2)), bottom = Math.min(height, 2 * Math.ceil(to / 2));
    const last = bands[bands.length - 1];
    if (bottom <= top) continue;
    if (last && top <= last[1] + 40) last[1] = Math.max(last[1], bottom);
    else bands.push([top, bottom]);
  }
  return bands.map(([top, bottom]) => ({ top, height: bottom - top }));
};

interface TextBand {
  top: number;
  picture: TextPicture;
}
interface TextPictures {
  /** Output frames at which the text changes. */
  frames: number[];
  /** Picture number i, in pieces (they are asked for in order). */
  picture: (i: number) => Promise<TextBand[]>;
}

type DrawText = (from: number, to: number) => Promise<TextPictures>;

/**
 * Starts the browser side. What it returns finds the distinct pictures of the
 * text in output frames [from, to) and photographs them.
 */
const textDrawer = async (res: Resources, browser: any, o: FastExportOptions, props: any, total: number): Promise<DrawText> => {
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

  // One tab for everything: more would share the same Chrome thread anyway.
  const openTab = async () => {
    const page = await browser.newPage({
      context: () => null, logLevel: "error", indent: false, pageIndex: 0, onBrowserLog: null, onLog: () => {},
    });
    await page.setViewport({ width, height, deviceScaleFactor: 1 });
    // tsx (npm run dev) wraps functions in a helper the page doesn't have.
    await page.evaluateOnNewDocument("window.__name = (f) => f");
    await page.evaluateOnNewDocument(
      (input: string) => {
        Object.assign(window, {
          remotion_puppeteerTimeout: 30000,
          remotion_isMainTab: false,
          remotion_mediaCacheSizeInBytes: null,
          remotion_initialMemoryAvailable: 1e9,
          remotion_sampleRate: 48000,
          remotion_inputProps: input,
          remotion_initialFrame: 0,
          remotion_attempt: 1,
          remotion_proxyPort: 0,
          remotion_audioEnabled: false,
          remotion_videoEnabled: true,
          remotion_logLevel: "error",
          remotion_broadcastChannel: new BroadcastChannel("remotion-video-frame-extraction"),
          process: { env: { NODE_ENV: "production" } },
        });
      },
      JSON.stringify(props)
    );
    await page.goto({ url: `http://localhost:${server.offthreadPort}`, timeout: 30000, options: {} });
    await page.evaluate("document.body.style.background = 'transparent'");
    const client = page._client();
    await client.send("Target.activateTarget", { targetId: page.target()._targetId });
    await client.send("Emulation.setDefaultBackgroundColorOverride", { color: { r: 0, g: 0, b: 0, a: 0 } });
    return { page, client };
  };

  const draw = async ({ page, client }: Awaited<ReturnType<typeof openTab>>, from: number, to: number): Promise<TextPictures> => {
    const sheet = (frames: number[], perSheet: number, bands: Array<{ top: number; height: number }>) =>
      page.evaluate(
        mount, "OverlaySheet", JSON.stringify({ ...props, sheet: { frames, perSheet, bands } }), total, fps, width, height
      );
    // Pass 1, no screenshots: when does the text change, and where is it? Many
    // frames at a time, because each new sheet costs a browser repaint.
    const all = Array.from({ length: to - from }, (_, i) => from + i);
    await sheet(all, LOOK, [{ top: 0, height }]);
    await page.evaluate("window.lastHtml = null");
    const found: Array<ReturnType<typeof inspect>> = [];
    for (let i = 0; i * LOOK < all.length; i++) {
      await page.evaluate(show, i, "OverlaySheet");
      found.push(await page.evaluate(inspect));
    }
    if (found.some((q) => q.blends)) throw new Error("text that blends with the footage");
    const frames = found.flatMap((q) => q.frames);
    const bands = mergeSpans(found.flatMap((q) => q.spans.map((t) => t.split(" ").map(Number) as [number, number])), height);
    if (!bands.length) return { frames: [], picture: async () => [] };
    const strip = bands.reduce((n, b) => n + b.height, 0);

    // Pass 2: photograph the strips, as many as fit the canvas per screenshot.
    const perSheet = Math.max(1, Math.floor(height / strip));
    const sheetH = perSheet * strip;
    const pngs: Buffer[] = [];
    await sheet(frames, perSheet, bands);
    for (let i = 0; i * perSheet < frames.length; i++) {
      await page.evaluate(show, i, "OverlaySheet");
      const { value } = await client.send("Page.captureScreenshot", {
        format: "png",
        captureBeyondViewport: false,
        optimizeForSpeed: true,
        fromSurface: true,
        clip: { x: 0, y: 0, width, height: sheetH, scale: 1 },
      });
      pngs.push(Buffer.from(value.data, "base64"));
    }

    let rgba: AsyncGenerator<Buffer> | undefined;
    let failed: Promise<void> | undefined;
    let have = -1;
    let current: Buffer;
    return {
      frames,
      async picture(i) {
        if (!rgba) {
          const unpack = res.ffmpeg([
            "-threads", "1", "-f", "image2pipe", "-framerate", "1", "-c:v", "png", "-i", "-",
            "-c:v", "rawvideo", "-pix_fmt", "rgba", "-fps_mode", "passthrough", "-f", "image2pipe", "-",
          ]);
          failed = finished(unpack);
          unpack.stdin!.end(Buffer.concat(pngs));
          rgba = pieces(unpack.stdout!, width * sheetH * 4);
        }
        for (; have < Math.floor(i / perSheet); have++) {
          const r = await rgba.next();
          if (r.done) {
            await failed;
            throw new Error("text pictures ended early");
          }
          current = r.value;
        }
        let y = (i % perSheet) * strip;
        return bands.map(({ top, height: h }) => {
          const picture = textPicture(current.subarray(y * width * 4, (y + h) * width * 4), width, h);
          y += h;
          // Ink on the edge of the strip means the strip was cut too tight.
          if ((picture.inkOnTop && top > 0) || (picture.inkOnBottom && top + h < height)) {
            throw new Error("text reaches outside its measured strip");
          }
          return { top, picture };
        });
      },
    };
  };

  const tab = await openTab();
  let last: Promise<unknown> = Promise.resolve();
  return (from, to) => {
    const drawing = last.then(() => draw(tab, from, to));
    last = drawing;
    drawing.catch(() => {}); // seen by whoever needs these pictures
    return drawing;
  };
};

// ----------------------------------------------------------------- export

/** Writes the finished MP4, or throws; then nothing usable is left behind. */
export async function fastExport(o: FastExportOptions): Promise<void> {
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
    await Promise.race([run(res, o, tmp, move), stalled]);
  } catch (err) {
    await res.close();
    fs.rmSync(o.outputLocation, { force: true });
    throw err;
  } finally {
    clearInterval(watchdog);
    await res.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

const run = async (res: Resources, o: FastExportOptions, tmp: string, move: (fraction: number) => void) => {
  const started = Date.now();
  const { width: W, height: H, fps } = o.props;
  const src = await readSource(o.sourcePath);
  const wanted = o.props.framing.source;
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
  const { plan, ...props } = composition.props as { plan: Plan };
  if (plan.unsupported) throw new Error(plan.unsupported);
  const total = composition.durationInFrames;
  for (const p of plan.clips.flatMap((c) => c.panels)) {
    if (p.width < 2 || p.height < 2) throw new Error("tiny panel");
  }

  // The clip is cut into slices that are worked on side by side: that is what
  // keeps every core busy. Each has its own decoders and encoder, and they are
  // joined without re-encoding, like the slices of the normal export. No more
  // slices than needed: each may have to decode seconds of source it doesn't show.
  const panels = Math.max(...plan.clips.map((c) => c.panels.length));
  const count = Math.max(1, Math.min(o.slices, Math.floor(total / MIN_SLICE_FRAMES), Math.floor(MAX_DECODERS / panels)));
  const slices = Array.from({ length: count }, (_, i) => ({
    file: path.join(tmp, `${i}.ts`),
    from: Math.round((total * i) / count),
    to: Math.round((total * (i + 1)) / count),
  }));
  const drawText = await textDrawer(res, browser, o, props, total);
  let done = 0;
  const tick = () => move(++done / total);
  const audio = path.join(tmp, "audio.wav");
  await Promise.all([
    writeAudio(res, src, plan, fps, audio),
    ...slices.map((s) => renderSlice(res, o, src, plan, drawText, s, count, tick)),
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
  console.log(`${LOG} ${total} frames in ${count} slices: ${((Date.now() - started) / 1000).toFixed(1)}s`);
};

/** Draws output frames [from, to) into a video file of their own. */
const renderSlice = async (
  res: Resources, o: FastExportOptions, src: Source, plan: Plan, drawText: DrawText,
  { file, from, to }: { file: string; from: number; to: number }, slices: number, tick: () => void
) => {
  const { width: W, height: H, fps } = o.props;
  // The clips (or parts of them) that play in this slice.
  let at = 0;
  const pieces = plan.clips.flatMap((clip) => {
    const first = Math.max(0, from - at), last = Math.min(clip.frames, to - at);
    at += clip.frames;
    return first < last ? [{ clip, first, last }] : [];
  });
  const painters = (i: number) =>
    i < pieces.length ? clipPainters(res, src, pieces[i].clip, pieces[i].first, fps, W, H) : [];
  // Start each clip's decoders while the one before plays: they take a moment.
  let current = painters(0);
  const drawFrom = (f: number) => drawText(f, Math.min(to, f + TEXT_FRAMES));
  let text = await drawFrom(from);
  let nextText = from + TEXT_FRAMES < to ? drawFrom(from + TEXT_FRAMES) : null;

  const encoder = res.ffmpeg([
    "-y", "-f", "image2pipe", "-frame_size", String(frameBytes(W, H)), "-c:v", "rawvideo",
    "-pixel_format", "yuvj420p", "-video_size", `${W}x${H}`, "-framerate", String(fps), "-i", "-",
    // Same colour labels as the normal export.
    "-c:v", "libx264", "-pix_fmt", "yuv420p", ...o.encoderArgs,
    "-threads", String(threadsEach(slices)),
    "-colorspace", "bt470bg", "-color_range", "pc", "-f", "mpegts", file,
  ]);
  const encoded = finished(encoder);
  const write = (b: Buffer) =>
    new Promise<void>((resolve, reject) => encoder.stdin!.write(b, (e) => (e ? reject(e) : resolve())));

  // Two buffers: one is being filled while the other is on its way to ffmpeg.
  const canvases = [0, 1].map(() => Buffer.alloc(frameBytes(W, H)));
  let writing: Promise<void> = Promise.resolve();
  let frame = from;
  let shown = -1;
  let picture: TextBand[] = [];
  for (const [i, { first, last }] of pieces.entries()) {
    const upcoming = painters(i + 1);
    for (let f = first; f < last; f++, frame++) {
      const out = canvases[frame % 2];
      fillBlack(out, W, H);
      for (const p of current) await p.paint(out, f);
      if (plan.dim[frame]) darken(out, W, H, plan.dim[frame]);
      if (nextText && frame > from && (frame - from) % TEXT_FRAMES === 0) {
        text = await nextText;
        nextText = frame + TEXT_FRAMES < to ? drawFrom(frame + TEXT_FRAMES) : null;
        shown = -1;
        picture = [];
      }
      while (shown + 1 < text.frames.length && text.frames[shown + 1] <= frame) {
        picture = await text.picture(++shown);
      }
      for (const p of picture) addText(out, W, H, p.picture, p.top);
      // If ffmpeg died, say why instead of "broken pipe".
      await writing.catch(async (e) => {
        await encoded;
        throw e;
      });
      writing = write(out);
      writing.catch(() => {});
      tick();
    }
    current.forEach((p) => p.stop());
    current = upcoming;
  }
  await writing.catch(() => {});
  encoder.stdin!.end();
  await encoded;
};
