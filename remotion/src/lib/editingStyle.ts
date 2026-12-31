import type { EditingLook, FramingConfig, LookPerson, StyleMoment, StyleMomentKind } from "./types";
import { sourceRangeToOutputRuns, sourceToOutputAll } from "./edl.ts";

/**
 * Editing styles: a finished look for a whole video (set, type, graphics and
 * where the speaker stands). The AI only fills in `framing.look.moments`; how a
 * moment is drawn lives in compositions/styles, one file per style. This file
 * holds the arithmetic, on a 1080x1920 stage. No React in here.
 */

export const STAGE_W = 1080;
export const STAGE_H = 1920;

// ---------------------------------------------------------------- easing
export const clamp = (x: number, a = 0, b = 1) => Math.min(b, Math.max(a, x));
export const mix = (a: number, b: number, k: number) => a + (b - a) * k;
export const expoOut = (x: number) => (x >= 1 ? 1 : 1 - 2 ** (-10 * x));
export const inOut = (x: number) => (x < 0.5 ? 4 * x ** 3 : 1 - (-2 * x + 2) ** 3 / 2);
export const smooth = (x: number) => x * x * (3 - 2 * x);
export const backOut = (x: number) => 1 + 2.2 * (x - 1) ** 3 + 1.2 * (x - 1) ** 2;
/** 0 to 1 while t runs from `at` to `at + dur`. */
export const ramp = (t: number, at: number, dur: number, ease = expoOut) => ease(clamp((t - at) / dur));

// ---------------------------------------------------------------- the speaker
export interface Shot {
  /** Height of the whole source picture on the stage. */
  h: number;
  /** Where the top of the head and its middle go. */
  top: number;
  cx: number;
  /** 0 = fills the stage, 1 = framed in a card (see FRAME). */
  framed: number;
}

/** The card a framed speaker sits in. */
export interface Frame {
  x: number; y: number; w: number; h: number; r: number;
  /** Where the top of the head goes and how tall it is; above `y` it sticks out of the card. */
  top: number;
  head: number;
}

/** Editorial Grid's card. */
export const FRAME: Frame = { x: 216, y: 1032, w: 648, h: 600, r: 26, top: 928, head: 330 };

const place = (p: LookPerson, top: number, cx: number, headHeight: number, foot: number, framed = 0): Shot => ({
  // A person cut off by the bottom of the source has to reach the stage's foot
  // (or the card's), whatever head size that gives.
  h: Math.max(headHeight / p.headHeight, (foot - top) / (1 - p.top)),
  top,
  cx,
  framed,
});

/** A headline with a second line: the head sits lower, to leave room for both. */
export const isStacked = (m: Pick<StyleMoment, "kind" | "accent">) =>
  m.kind === "headline" && !!m.accent;

/**
 * A tall recording cuts the speaker off at both sides, so they can't step aside:
 * a list then goes above them, in the framed shot.
 */
export const listAbove = (aspect: number) => aspect < 1;

export const shotFor = (m: StyleMoment | null, p: LookPerson, aspect: number): Shot => {
  const shot = placeFor(m, p, aspect);
  // ...and the picture stays as wide as the stage, so those cut-off sides never show.
  return aspect < 1 && !shot.framed ? { ...shot, h: Math.max(shot.h, STAGE_W / aspect) } : shot;
};

const placeFor = (m: StyleMoment | null, p: LookPerson, aspect: number): Shot => {
  switch (m?.kind) {
    case "card":
    case "radar":
    case "follow":
      return place(p, 742, 540, 380, STAGE_H);
    case "list":
      if (listAbove(aspect)) return place(p, 928, 540, 330, FRAME.y + FRAME.h, 1);
      return place(p, 640, 775, 400, STAGE_H);
    case "number":
    case "steps":
    case "compare":
      return place(p, 928, 540, 330, FRAME.y + FRAME.h, 1);
    default:
      return m && isStacked(m) ? place(p, 650, 540, 440, STAGE_H) : place(p, 440, 488, 440, STAGE_H);
  }
};

/** The speaker inside a style's card. A tall recording also has to be as wide as the card, as long as the head fits. */
const framedShot = (p: LookPerson, aspect: number, f: Frame) => {
  const shot = place(p, f.top, f.x + f.w / 2, f.head, f.y + f.h, 1);
  const widest = (0.85 * (f.y + f.h - f.top)) / p.headHeight;
  return { ...shot, h: Math.max(shot.h, Math.min(f.w / aspect, widest)) };
};

/**
 * Where the speaker stands in the styles that keep them in their own room: close
 * to the camera, words on the chest. `alsoFramed` are the kinds a style gives a
 * full scene besides the usual ones.
 */
export const closeShot = (
  m: StyleMoment | null, p: LookPerson, aspect: number, frame: Frame, alsoFramed: StyleMomentKind[] = []
): Shot => {
  const kind = m?.kind;
  if (kind && (["number", "steps", "compare", ...alsoFramed].includes(kind) || (kind === "list" && listAbove(aspect)))) {
    return framedShot(p, aspect, frame);
  }
  // A small head isn't blown up past what the recording can take.
  const head = (px: number) => Math.min(px, 2100 * p.headHeight);
  const shot = kind === "card" || kind === "radar" || kind === "follow" ? place(p, 760, 540, head(400), STAGE_H)
    : kind === "list" ? place(p, 620, 800, head(420), STAGE_H)
    : m && isBehind(m) ? place(p, 480, 540, head(600), STAGE_H)
    : place(p, 330, 540, head(740), STAGE_H);
  return aspect < 1 ? { ...shot, h: Math.max(shot.h, STAGE_W / aspect) } : shot;
};

/** A headline whose first words stand tall behind the speaker's head. */
export const isBehind = (m: Pick<StyleMoment, "kind" | "behind">) => m.kind === "headline" && !!m.behind;

/** The untouched recording at the start, filling the whole frame. */
export const rawShot = (p: LookPerson, aspect: number): Shot => {
  const h = Math.max(STAGE_H, STAGE_W / aspect);
  return { h, top: p.top * h, cx: STAGE_W / 2, framed: 0 };
};

export const mixShot = (a: Shot, b: Shot, k: number): Shot => ({
  h: mix(a.h, b.h, k),
  top: mix(a.top, b.top, k),
  cx: mix(a.cx, b.cx, k),
  framed: mix(a.framed, b.framed, k),
});

/** Box of the source picture on the stage. */
export const shotBox = (s: Shot, p: LookPerson, aspect: number) => {
  const width = s.h * aspect;
  let left = s.cx - p.cx * width;
  // A tall source has no room beside the person: never show its cut-off side.
  if (aspect < 1 && s.framed < 0.5) left = width >= STAGE_W ? clamp(left, STAGE_W - width, 0) : (STAGE_W - width) / 2;
  return { left, top: s.top - p.top * s.h, width, height: s.h };
};

// ---------------------------------------------------------------- timing
export interface PlacedMoment {
  moment: StyleMoment;
  /** Output frames. */
  from: number;
  to: number;
  /** Seconds from the start of the moment to each of its cues. */
  cues: number[];
}

/** Every showing of every moment on the output timeline, in order. */
export const placeMoments = (framing: FramingConfig, look: EditingLook, fps: number): PlacedMoment[] => {
  const out: PlacedMoment[] = [];
  for (const moment of look.moments) {
    for (const run of sourceRangeToOutputRuns(framing, moment.startFrame, moment.endFrame, fps)) {
      const cues = (moment.cues ?? []).map((c) => {
        const at = sourceToOutputAll(framing, c, fps).find((f) => f >= run.outStart && f < run.outEnd);
        return at === undefined ? -1 : (at - run.outStart) / fps;
      });
      out.push({ moment, from: run.outStart, to: run.outEnd, cues });
    }
  }
  return out.sort((a, b) => a.from - b.from);
};

/** When part `i` of `n` comes on: at its spoken word, else evenly spread. */
export const cueTime = (cues: number[], i: number, n: number, seconds: number) => {
  const even = 0.15 + (i / Math.max(1, n)) * Math.min(seconds * 0.6, 0.7 * n);
  // Leave every part long enough on screen to be read.
  return Math.min(cues[i] !== undefined && cues[i] >= 0 ? cues[i] : even, Math.max(0.1, seconds - 0.6));
};

/** The moment on screen at a frame and the one before it. */
export const momentAt = (placed: PlacedMoment[], frame: number) => {
  let i = placed.length - 1;
  while (i >= 0 && placed[i].from > frame) i--;
  const now = i >= 0 && frame < placed[i].to ? placed[i] : null;
  const since = now ? now.from : i >= 0 ? placed[i].to : 0;
  const before = now ? placed[i - 1] : placed[i];
  return { now, since, before: before && since - before.to <= 1 ? before : null };
};

// ---------------------------------------------------------------- type
// Letter widths of Anton, in thousandths of an em. They let a word fill an exact
// box without measuring, so the preview and the export always agree.
const ADV: Record<string, number> = {
  "1": 331, A: 485, B: 479, C: 474, D: 493, E: 412, F: 399, G: 485, H: 499, I: 227, J: 466, K: 472, L: 397, M: 746,
  N: 498, O: 486, P: 472, Q: 494, R: 477, S: 461, T: 396, U: 474, V: 469, W: 712, X: 484, Y: 446, Z: 410, $: 462,
  "/": 405, "?": 492, "!": 229, "%": 1057, ",": 236, ".": 229, "+": 355, "-": 311, "'": 214, "\u2019": 232,
  "&": 520, ":": 242, " ": 200,
};
export const CAP = 0.859; // cap height of Anton, in em
export const CAP_TOP = 0.317; // space above the caps at line-height 1.505
/** False for scripts whose letters can't be placed one by one. */
export const hasWidths = (s: string) => /^[\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Greek}\p{N}\p{P}\p{S}\p{Zs}]*$/u.test(s);
export const letterWidth = (g: string) => (ADV[g] ?? ADV[g.normalize("NFD")[0]] ?? 494) / 1000 - 0.006;

/** Width of a line of capitals at cap height h. */
export const lineWidth = (s: string, h: number) => ([...s].reduce((a, g) => a + letterWidth(g), 0) * h) / CAP;

export interface FittedLine { x: number; y: number; w: number; h: number; stretch: number }

/** Fit a line into a box: stretched a little to fill it, smaller when long. */
export const fitLine = (
  s: string, box: { x: number; y: number; w: number; h: number }, align: "left" | "center" | "right" = "center"
): FittedLine => {
  let h = box.h;
  let stretch = box.w / Math.max(1, lineWidth(s, h));
  if (stretch < 0.78) {
    h *= stretch / 0.78;
    stretch = 0.78;
  }
  stretch = Math.min(stretch, 1.2);
  const w = lineWidth(s, h) * stretch;
  const spare = box.w - w;
  return { x: box.x + (align === "left" ? 0 : align === "right" ? spare : spare / 2), y: box.y + (box.h - h), w, h, stretch };
};

// The other styles' fonts: advance widths in hundredths of an em, measured in
// Chrome at the weight they are used in.
const CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789 .,:!?'-+$%/&";
const widths = (row: string) => new Map(row.split(" ").map((w, i) => [CHARS[i], Number(w) / 100]));
const INTER = widths("71 64 73 70 60 58 73 72 25 56 68 55 89 72 75 63 75 65 65 63 70 71 100 69 68 63 55 59 55 59 56 32 59 58 24 24 54 24 88 58 58 59 59 37 51 32 58 55 81 53 55 52 64 39 59 62 65 60 61 56 61 61 22 24 24 24 24 56 27 44 65 65 92 36 64");
const TABLES = {
  black: { of: widths("78 65 73 71 63 60 74 73 28 59 73 58 92 74 75 65 75 67 69 66 71 76 105 74 73 65 58 63 58 63 58 36 63 62 28 28 59 28 92 62 61 63 63 43 56 37 62 59 88 56 59 56 68 41 63 64 69 62 65 60 64 65 25 27 27 27 27 60 29 46 68 69 102 40 68"), spacing: -0.03 }, // its space is widened by .07em in the kit
  inter: { of: INTER, spacing: -0.02 },
  thin: { of: INTER, spacing: -0.02 }, // a little narrower than that
  tight: { of: widths("71 63 72 69 58 55 73 71 25 54 66 54 88 70 75 61 75 62 62 64 70 71 100 68 69 63 55 60 55 60 56 35 60 59 24 24 55 24 88 59 58 60 60 38 53 36 59 55 82 54 55 54 66 40 60 63 65 61 63 57 63 63 20 30 32 30 31 53 31 44 65 62 83 36 64"), spacing: -0.015 },
  serif: { of: widths("44 47 46 53 45 41 51 55 25 25 49 41 67 54 54 47 54 51 42 46 54 44 65 47 48 43 47 43 35 47 35 25 40 48 29 27 45 24 75 52 41 45 43 37 30 27 51 41 61 45 42 39 46 25 40 37 39 39 41 37 44 41 17 22 22 30 28 36 24 43 53 42 59 26 53"), spacing: 0 },
};
export type StyleFont = keyof typeof TABLES | "anton";
/** Width in pixels of a line set at `size`. */
export const textWidth = (s: string, font: StyleFont, size: number) => {
  if (font === "anton") return lineWidth(s, size * CAP);
  const { of, spacing } = TABLES[font];
  return [...s].reduce((a, g) => a + (of.get(g) ?? of.get(g.normalize("NFD")[0]) ?? 0.66) + spacing, 0) * size;
};
export const textFits = hasWidths;
/** The font size and sideways stretch at which capitals fill a box as tall as `h`, like fitLine. */
export const fitText = (s: string, font: StyleFont, box: { w: number; h: number }, narrowest = 0.62, widest = 1.15) => {
  const cap = font === "anton" ? CAP : 0.727;
  let size = box.h / cap;
  let stretch = box.w / Math.max(1, textWidth(s, font, size));
  if (stretch < narrowest) {
    size *= stretch / narrowest;
    stretch = narrowest;
  }
  return { size, stretch: Math.min(stretch, widest), h: size * cap };
};

/** What each kind of moment is called in the editor and which words it shows. */
export const MOMENT_KINDS: Record<StyleMomentKind, { label: string; fields: ("title" | "accent" | "detail" | "button" | "value")[]; items: number }> = {
  headline: { label: "Big words", fields: ["title", "accent"], items: 0 },
  list: { label: "You on the side, list beside you", fields: ["title"], items: 4 },
  card: { label: "Card above you", fields: ["title", "accent", "detail", "button"], items: 0 },
  number: { label: "Big number", fields: ["value", "title"], items: 0 },
  steps: { label: "Steps", fields: [], items: 4 },
  compare: { label: "This against that", fields: [], items: 2 },
  radar: { label: "Names around you", fields: ["title"], items: 4 },
  follow: { label: "Subscribe pop-up", fields: ["title", "button"], items: 0 },
};
