import { parentPort, workerData } from "node:worker_threads";
import { Resources, finished, pieces } from "./fast-procs.js";
import {
  addText,
  blurredBackdrop,
  darken,
  fillBlack,
  frameBytes,
  pasteWindow,
  textPicture,
  type TextPicture,
} from "./pixels.js";

/**
 * One slice of the fast export (see fast-export.ts), run on a thread of its own:
 * decode the footage, lay out the panels, put the text on top, encode.
 */

export interface Source {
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
export interface PlanClip {
  frames: number;
  trimBefore: number;
  background: { left: number; top: number; width: number; height: number } | null;
  panels: Panel[];
}
export interface Plan {
  unsupported: string | null;
  clips: PlanClip[];
  dim: Record<number, number>;
  volume: number;
}

/** The layer of image overlays: the fades darken it too, unlike the text. */
const UNDER_FADES = 0;

/** Photographs of one text layer over a stretch of the clip. */
export interface TextLayer {
  /** Index in SHEET_LAYERS (remotion/src/compositions/ShortVideo.tsx). */
  layer: number;
  /** Output frames at which this layer changes, one picture each. */
  frames: number[];
  /** The strip of the canvas they show. */
  top: number;
  height: number;
  /** PNGs, each a stack of `perSheet` pictures. */
  perSheet: number;
  sheets: Uint8Array[];
}

export interface SliceJob {
  src: Source;
  plan: Plan;
  /** Output frames [from, to) go into `file`. */
  from: number;
  to: number;
  file: string;
  width: number;
  height: number;
  fps: number;
  threads: number;
  encoderArgs: string[];
}

/** Slice -> export: a drawn frame, or a request for the text of frames [from, to). */
export type FromSlice = { type: "frame" } | { type: "text"; id: number; from: number; to: number; margin: number };
/** Export -> slice: the text asked for, or stop everything now. */
export type ToSlice = { type: "text"; id: number; layers: TextLayer[] } | { type: "stop" };

/** Text is asked for in stretches of this many frames, one stretch ahead. */
const TEXT_FRAMES = 120;
/** Extra rows above and below when text turns out taller than measured. */
const WIDER = 240;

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

/**
 * Along one axis: which stretch of the source to enlarge, to how many pixels, and
 * where in that the window starts at each output frame. A window that stands still
 * stays sharpest (and is quickest to copy) on whole pixels, even ones because the
 * colour is stored at half size; so then a stretch is picked that makes it land on
 * one. A moving window keeps its fractions, or a slow pan would visibly step.
 */
export const cutOut = (positions: number[], window: number, scale: number, size: number) => {
  let min = Infinity, max = -Infinity;
  for (const p of positions) {
    min = Math.min(min, p);
    max = Math.max(max, p);
  }
  const stretch = (start: number) => {
    const length = Math.min(size - start, 2 * Math.ceil(((max + window) / scale - start) / 2) + 2);
    const big = Math.max(window, even(length * scale));
    // Rounding `big` changes the scale a hair: line up the middle of the window.
    const real = big / length;
    const at = (p: number) =>
      Math.min(big - window, Math.max(0, ((p + window / 2) / scale - start) * real - window / 2));
    return { start, length, big, at };
  };
  const first = Math.max(0, 2 * Math.floor(min / scale / 2) - 2);
  let best = stretch(first);
  if (max - min > 0.1) return { ...best, at: positions.map(best.at) };
  const miss = (s: typeof best) => Math.abs(s.at(min) - even(s.at(min)));
  for (let start = first - 2; start >= Math.max(0, first - 20); start -= 2) {
    const s = stretch(start);
    if (miss(s) < miss(best) - 0.01) best = s;
  }
  const rest = miss(best) < 0.3 ? even(best.at(min)) : Math.round(best.at(min));
  return { ...best, at: positions.map(() => Math.min(best.big - window, rest)) };
};

/** The part of the source a panel shows, enlarged, and its window on that. */
const panelWindow = (src: Source, panel: Panel) => {
  const w = even(panel.width), h = even(panel.height);
  return {
    w, h,
    x: cutOut(panel.x, w, panel.videoW / src.width, src.width),
    y: cutOut(panel.y, h, panel.videoH / src.height, src.height),
  };
};

/** The browser shows the last source frame at or before each output frame's time. */
const sourceFrameOf = (src: Source, clip: PlanClip, fps: number) => (f: number) =>
  Math.min(src.frames - 1, Math.floor(((clip.trimBefore + f) / fps) * src.fps + 0.01));

/** For frameFingerprints() in reuse.ts: all that decides a clip's footage at a frame, per panel. */
export const footageWindows = (src: Source, clip: PlanClip, fps: number): Array<(f: number) => unknown> =>
  clip.panels.map((panel) => {
    const { x, y } = panelWindow(src, panel);
    const sourceFrame = sourceFrameOf(src, clip, fps);
    return (f) => {
      const i = Math.min(f, panel.x.length - 1);
      return [sourceFrame(f), x.start, x.length, x.big, x.at[i], y.start, y.length, y.big, y.at[i]];
    };
  });

/** Draws one panel of a clip: a (moving) window onto the enlarged video. */
const panelPainter = (
  res: Resources, src: Source, panel: Panel, background: Box | null, sourceFrame: (f: number) => number, first: number, W: number, H: number
): Painter => {
  const left = even(panel.left), top = even(panel.top);
  const { w, h, x, y } = panelWindow(src, panel);
  const dec = decode(
    res, src, sourceFrame(first),
    `crop=${x.length}:${y.length}:${x.start}:${y.start},scale=${x.big}:${y.big}:flags=bilinear:${TO_JPEG_COLOURS}`,
    x.big, y.big
  );
  // The backdrop is made from the panel's own picture: no second decoder.
  const backdrop = background && blurredBackdrop(W, H, background, x.big, y.big, top, top + h);
  return {
    stop: dec.stop,
    async paint(out, f) {
      const pic = await dec.frame(sourceFrame(f));
      backdrop?.(out, pic);
      const i = Math.min(f, panel.x.length - 1);
      pasteWindow(out, W, H, left, top, w, h, pic, x.big, y.big, x.at[i], y.at[i]);
    },
  };
};

const clipPainters = (res: Resources, src: Source, clip: PlanClip, first: number, fps: number, W: number, H: number): Painter[] => {
  const sourceFrame = sourceFrameOf(src, clip, fps);
  return clip.panels.map((p) => panelPainter(res, src, p, clip.background, sourceFrame, first, W, H));
};

// ------------------------------------------------------------------- text

/** Lays one text layer over the frames of its stretch, which come in order. */
const layerPainter = (res: Resources, first: TextLayer, W: number, H: number, wider: () => Promise<TextLayer>) => {
  let { frames, top, height, perSheet, sheets } = first;
  let rgba: AsyncGenerator<Buffer> | undefined;
  let failed: Promise<void> | undefined;
  let sheet = -1;
  let current: Buffer;
  let shown = -1;
  let picture: TextPicture | undefined;
  const load = async (): Promise<TextPicture> => {
    if (!rgba) {
      const unpack = res.ffmpeg([
        "-threads", "1", "-f", "image2pipe", "-framerate", "1", "-c:v", "png", "-i", "-",
        "-c:v", "rawvideo", "-pix_fmt", "rgba", "-fps_mode", "passthrough", "-f", "image2pipe", "-",
      ]);
      failed = finished(unpack);
      unpack.stdin!.end(Buffer.concat(sheets));
      rgba = pieces(unpack.stdout!, W * perSheet * height * 4);
    }
    for (; sheet < Math.floor(shown / perSheet); sheet++) {
      const r = await rgba.next();
      if (r.done) {
        await failed;
        throw new Error("text pictures ended early");
      }
      current = r.value;
    }
    const y = (shown % perSheet) * height;
    return textPicture(current.subarray(y * W * 4, (y + height) * W * 4), W, height);
  };
  return async (out: Buffer, frame: number): Promise<void> => {
    const before = shown;
    while (shown + 1 < frames.length && frames[shown + 1] <= frame) shown++;
    if (shown !== before) {
      picture = await load();
      // Ink on the edge of the strip means the strip was cut too tight.
      const cutOff = (p: TextPicture) => (p.inkOnTop && top > 0) || (p.inkOnBottom && top + height < H);
      if (cutOff(picture)) {
        ({ frames, top, height, perSheet, sheets } = await wider());
        rgba = undefined;
        sheet = -1;
        picture = await load();
        if (cutOff(picture)) throw new Error("text reaches outside its measured strip");
      }
    }
    if (picture) addText(out, W, H, picture, top);
  };
};

// ------------------------------------------------------------------ slice

/** Draws output frames [from, to) into a video file of their own. */
const renderSlice = async (
  res: Resources, { src, plan, from, to, file, width: W, height: H, fps, threads, encoderArgs }: SliceJob,
  askText: (from: number, to: number, margin: number) => Promise<TextLayer[]>, tick: () => void
) => {
  // The clips (or parts of them) that play in this slice.
  let at = 0;
  const parts = plan.clips.flatMap((clip) => {
    const first = Math.max(0, from - at), last = Math.min(clip.frames, to - at);
    at += clip.frames;
    return first < last ? [{ clip, first, last }] : [];
  });
  const painters = (i: number) =>
    i < parts.length ? clipPainters(res, src, parts[i].clip, parts[i].first, fps, W, H) : [];
  // Start each clip's decoders while the one before plays: they take a moment.
  let current = painters(0);
  const askFrom = async (f: number) => {
    const until = Math.min(to, f + TEXT_FRAMES);
    return (await askText(f, until, 0)).map((layer) => ({
      underFades: layer.layer === UNDER_FADES,
      paint: layerPainter(res, layer, W, H, async () => {
        const again = await askText(f, until, WIDER);
        return again.find((l) => l.layer === layer.layer)!;
      }),
    }));
  };
  let text = await askFrom(from);
  let nextText = from + TEXT_FRAMES < to ? askFrom(from + TEXT_FRAMES) : null;

  const encoder = res.ffmpeg([
    "-y", "-f", "image2pipe", "-frame_size", String(frameBytes(W, H)), "-c:v", "rawvideo",
    "-pixel_format", "yuvj420p", "-video_size", `${W}x${H}`, "-framerate", String(fps), "-i", "-",
    // Same colour labels as the normal export.
    "-c:v", "libx264", "-pix_fmt", "yuv420p", ...encoderArgs,
    "-threads", String(threads),
    "-colorspace", "bt470bg", "-color_range", "pc", "-f", "mpegts", file,
  ]);
  const encoded = finished(encoder);
  const write = (b: Buffer) =>
    new Promise<void>((resolve, reject) => encoder.stdin!.write(b, (e) => (e ? reject(e) : resolve())));

  // Two buffers: one is being filled while the other is on its way to ffmpeg.
  const canvases = [0, 1].map(() => Buffer.alloc(frameBytes(W, H)));
  let writing: Promise<void> = Promise.resolve();
  let frame = from;
  for (const [i, { first, last }] of parts.entries()) {
    const upcoming = painters(i + 1);
    for (let f = first; f < last; f++, frame++) {
      const out = canvases[frame % 2];
      fillBlack(out, W, H);
      for (const p of current) await p.paint(out, f);
      if (nextText && frame > from && (frame - from) % TEXT_FRAMES === 0) {
        text = await nextText;
        nextText = frame + TEXT_FRAMES < to ? askFrom(frame + TEXT_FRAMES) : null;
      }
      for (const layer of text) if (layer.underFades) await layer.paint(out, frame);
      if (plan.dim[frame]) darken(out, W, H, plan.dim[frame]);
      for (const layer of text) if (!layer.underFades) await layer.paint(out, frame);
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

// Runs only as a worker thread; not when a test imports this file.
if (parentPort) {
  const port = parentPort;
  const send = (m: FromSlice) => port.postMessage(m);
  const res = new Resources();
  const waiting = new Map<number, (layers: TextLayer[]) => void>();
  port.on("message", (m: ToSlice) => {
    if (m.type === "text") waiting.get(m.id)?.(m.layers);
    else void res.close().then(() => process.exit());
  });
  let asked = 0;
  const askText = (from: number, to: number, margin: number) =>
    new Promise<TextLayer[]>((resolve) => {
      const id = asked++;
      waiting.set(id, (layers) => {
        waiting.delete(id);
        resolve(layers);
      });
      send({ type: "text", id, from, to, margin });
    });
  try {
    await renderSlice(res, workerData as SliceJob, askText, () => send({ type: "frame" }));
  } finally {
    await res.close();
    port.close();
  }
}
