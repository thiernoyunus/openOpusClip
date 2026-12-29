import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { localSourcePath } from "./source-proxy.js";
import type { Plan } from "./fast-slice.js";

/**
 * Exporting again without doing everything again.
 *
 * Each fast export leaves a small note beside its file: what went into it, and a
 * fingerprint of every frame. The next export of the same clip then either gets
 * that file back (nothing changed), or copies the stretches whose frames are all
 * the same and only draws and encodes the rest (see run() in fast-export.ts).
 * A missed match costs time, a false one gives a wrong video: whenever something
 * can't be known for sure, there is no match.
 */

export interface PastExport {
  /** The finished file, its size and time. Another size or time = not that file anymore. */
  file: string;
  size: number;
  mtimeMs: number;
  /** Fingerprint of everything that went into it. */
  inputs: string;
  /** Fingerprint of what every frame depends on: footage file, canvas, encoder, app. */
  basis: string;
  frames: string[];
  /** First frame of each stretch that can be decoded on its own. */
  keyframes: number[];
}

/** Notes kept per clip. They are deleted with the project's folder. */
const KEEP = 5;
/** Pieces shorter than this join badly (see MIN_LAST_SLICE_FRAMES in slicing.ts). */
const MIN_PIECE = 30;

export const sha = (...parts: string[]) =>
  crypto.createHash("sha256").update(parts.join("\0")).digest("hex").slice(0, 20);

let app: string | undefined;
/** Changes with the app: its drawing code and fonts, this service, Remotion, Chrome, the settings. */
export const appFingerprint = (bundleLocation: string, browser: string | undefined): string => {
  if (app) return app;
  const hash = crypto.createHash("sha256");
  const add = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const file = path.join(dir, e.name);
      if (e.isDirectory()) add(file);
      else if (!e.name.endsWith(".map")) hash.update(`${e.name}\0`).update(fs.readFileSync(file));
    }
  };
  add(bundleLocation);
  add(import.meta.dirname);
  const settings = Object.entries(process.env).filter(([k]) => k.startsWith("RENDER_"));
  hash.update(JSON.stringify([
    settings.sort(), process.platform, process.arch, os.release(), browser ?? null,
    browser ? fs.statSync(browser).mtimeMs : null,
    fs.readFileSync(path.join(import.meta.dirname, "../node_modules/@remotion/renderer/package.json"), "utf8"),
  ]));
  return (app = hash.digest("hex"));
};

/**
 * Fingerprints of one export's inputs. Null = something in it can't be pinned
 * down, such as a picture from the internet, so it must not be reused.
 */
export const fingerprints = (props: any, outputDir: string, app: string): { inputs: string; basis: string } | null => {
  const files = new Map<string, string>();
  let unsure = false;
  const pin = (url: string): string => {
    const file = localSourcePath(url, outputDir);
    const stat = file && fs.statSync(file, { throwIfNoEntry: false });
    if (!stat) {
      unsure = true;
      return url;
    }
    // Without the address: the port can differ between starts.
    const pinned = `${path.relative(outputDir, file)}|${stat.size}|${stat.mtimeMs}`;
    files.set(url, pinned);
    return pinned;
  };
  const { videoUrl, ...rest } = props;
  // An edited clip is made from its source; videoUrl is just the export before this one.
  const relevant = props.framing && props.sourceVideoUrl
    ? { ...rest, framing: { ...props.framing, editedAt: undefined } }
    : { ...rest, videoUrl };
  const text = JSON.stringify(relevant, (key, value) =>
    typeof value === "string" && (/url$/i.test(key) || /^(https?|file|blob):/i.test(value)) ? pin(value) : value
  );
  if (unsure) return null;
  const { width, height, fps } = props;
  return {
    inputs: sha(app, text),
    basis: sha(app, files.get(props.framing ? props.sourceVideoUrl : videoUrl) ?? "", JSON.stringify([width, height, fps])),
  };
};

// ------------------------------------------------------------------ notes

const notesFile = (dir: string, clipIndex: number) => path.join(dir, `remotion_${clipIndex}.reuse.json`);

/** Past exports of a clip whose files are still there, untouched. Newest first. */
export const pastExports = (dir: string, clipIndex: number): PastExport[] => {
  try {
    const notes: PastExport[] = JSON.parse(fs.readFileSync(notesFile(dir, clipIndex), "utf8"));
    return notes.map((n) => ({ ...n, file: path.join(dir, path.basename(n.file)) })).filter((n) => {
      const stat = fs.statSync(n.file, { throwIfNoEntry: false });
      return stat?.size === n.size && stat.mtimeMs === n.mtimeMs;
    });
  } catch {
    return []; // none yet, or unreadable
  }
};

export const remember = (clipIndex: number, file: string, made: Omit<PastExport, "file" | "size" | "mtimeMs">) => {
  const dir = path.dirname(file);
  const { size, mtimeMs } = fs.statSync(file);
  const notes = [{ file, size, mtimeMs, ...made }, ...pastExports(dir, clipIndex)].slice(0, KEEP);
  const target = notesFile(dir, clipIndex);
  fs.writeFileSync(`${target}.tmp`, JSON.stringify(notes));
  fs.renameSync(`${target}.tmp`, target);
};

// ----------------------------------------------------------------- frames

const PLAN_KEYS = new Set(["unsupported", "clips", "dim", "volume"]);
const CLIP_KEYS = new Set(["frames", "trimBefore", "background", "panels"]);
const PANEL_KEYS = new Set(["left", "top", "width", "height", "videoW", "videoH", "x", "y"]);

/**
 * May frames of this export be compared one by one? Only while frameFingerprints()
 * covers all there is to see: anything newer than it is a no.
 */
export const comparable = (props: any, plan: Plan): boolean => {
  const only = (o: object, known: Set<string>) => Object.keys(o).every((k) => known.has(k));
  const f = props.framing ?? {}; // {} = never edited
  return (
    only(plan, PLAN_KEYS) &&
    plan.clips.every((c) => only(c, CLIP_KEYS) && c.panels.every((p) => only(p, PANEL_KEYS))) &&
    !f.broll?.length && !f.overlays?.length &&
    !(f.transitions?.cutCrossfade && f.transitions.cutStyle === "zoom")
  );
};

/** What each output frame's picture is made of, without its place in the clip. */
export const frameFingerprints = (
  plan: Plan,
  /** `[clip][panel]`: which source frame and which window of it are shown at a frame. */
  footage: Array<Array<(f: number) => unknown>>,
  /** `[layer][frame]`: fingerprint of the text. */
  text: string[][]
): string[] => {
  let at = 0;
  return plan.clips.flatMap((clip, c) => {
    const fixed = JSON.stringify([clip.background, clip.panels.map((p) => [p.left, p.top, p.width, p.height, p.videoW, p.videoH])]);
    return Array.from({ length: clip.frames }, (_, f) => {
      const frame = at++;
      const words = text.map((layer) => layer[frame]);
      if (words.some((w) => !w)) throw new Error(`text of frame ${frame} was not looked at`);
      return sha(fixed, JSON.stringify([footage[c].map((p) => p(f)), plan.dim[frame] ?? 0, words]));
    });
  });
};

/** Output frames [from, to): copied from frame `old` on of the earlier export, or made new. */
export interface Piece {
  from: number;
  to: number;
  old?: number;
}

export const newFrames = (pieces: Piece[]) => pieces.reduce((n, p) => n + (p.old === undefined ? p.to - p.from : 0), 0);

/** Which parts of the new export are, frame for frame, whole stretches of the old one? */
export const planPieces = (old: Pick<PastExport, "frames" | "keyframes">, frames: string[]): Piece[] => {
  const starts = new Map<string, number[]>();
  old.keyframes.forEach((k, i) => starts.set(old.frames[k], [...(starts.get(old.frames[k]) ?? []), i]));
  const endOf = (i: number) => old.keyframes[i + 1] ?? old.frames.length;
  // One entry per copied stretch, or per run of frames that has to be made new.
  const parts: Piece[] = [];
  for (let at = 0; at < frames.length; ) {
    const i = starts.get(frames[at])?.find((i) => {
      const k = old.keyframes[i], n = endOf(i) - k;
      return at + n <= frames.length && old.frames.slice(k, k + n).every((h, j) => h === frames[at + j]);
    });
    const n = i === undefined ? 1 : endOf(i) - old.keyframes[i];
    parts.push({ from: at, to: at + n, old: i === undefined ? undefined : old.keyframes[i] });
    at += n;
  }
  const join = () => {
    const runs: Piece[] = [];
    for (const p of parts) {
      const last = runs.at(-1);
      const next = last?.old === undefined ? undefined : last.old + last.to - last.from;
      if (last && p.old === next) last.to = p.to;
      else runs.push({ ...p });
    }
    return runs;
  };
  for (;;) {
    const runs = join();
    const short = runs.find((r) => r.to - r.from < MIN_PIECE);
    if (!short || runs.length === 1) return runs;
    // Too short to join well: make it new, together with a stretch next to it.
    const redo = short.old !== undefined
      ? parts.filter((p) => p.from >= short.from && p.to <= short.to)
      : [parts.find((p) => p.from === short.to) ?? parts.find((p) => p.to === short.from)!];
    for (const p of redo) p.old = undefined;
  }
};
