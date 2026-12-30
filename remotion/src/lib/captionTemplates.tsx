import React from "react";
import { interpolate, spring, random, Easing } from "remotion";
import type { SubtitleStyle, SubtitleAnimation, CaptionWord } from "./types";
import type { GroupingOptions } from "./captions";
import { CAPTION_STOPWORDS } from "./captions";
import { LIBRARY_TEMPLATES } from "./captionLibrary";
import { isRTL } from "./rtl";

/**
 * Caption template system.
 *
 * A template owns how a single word looks and animates. Subtitles.tsx provides
 * the shared scaffold (timing, grouping, positioning, fade) and delegates each
 * word to `renderWord`. Classic templates reproduce the original 4 animations;
 * the "effects" templates are ports of the HeyGen HyperFrames caption styles
 * (GSAP timelines re-expressed as Remotion frame math).
 */

export interface WordRenderArgs {
  word: string;
  isActive: boolean; // the word being spoken right now
  isPast: boolean; // already spoken within this block
  frame: number; // block-relative frame (0 at block start)
  fps: number;
  wordStartFrame: number; // block-relative
  wordEndFrame: number; // block-relative
  style: SubtitleStyle;
  fontStack: string;
  uppercase: boolean;
  seed: number; // stable per-word seed for deterministic randomness
  isEmphasis?: boolean; // the one "key" word in the block (drives size-contrast styles)
  accentColor?: string; // per-word color override (e.g. DOAC emotion accent)
  rtl?: boolean; // the caption line reads right to left
  role?: string; // per-word layout role from template.assignRoles (e.g. DOAC lead/big/tail)
  box?: boolean; // DOAC: white on a red box
  blockDurationFrames?: number; // how long the block is on screen (for exit animations)
}

/** One word of a caption, for styles that draw the whole caption themselves. */
export interface BlockWord {
  text: string;
  start: number; // block-relative frames
  end: number;
  active: boolean;
  past: boolean;
  highlight: boolean;
  /** Opacity from a "Typewriter" caption animation; undefined = none chosen. */
  gate?: number;
}

export interface BlockRenderArgs {
  words: BlockWord[];
  frame: number; // block-relative
  fps: number;
  style: SubtitleStyle;
  fontStack: string;
  rtl: boolean;
  durationFrames: number;
  /** Which caption of the clip this is, counted from 0. */
  index?: number;
  /** The caption just before this one, when it was still up a moment ago. */
  previous?: string;
  /** A small picker tile rather than the video. */
  compact?: boolean;
}

/** A per-template tunable surfaced as a slider in the customize panel. */
export interface CaptionExtra {
  key: string;
  label: string;
  min: number;
  max: number;
  step: number;
  default: number;
}

export interface CaptionTemplate {
  id: string;
  label: string;
  category: "classic" | "effects";
  /**
   * The style already animates each word in on its own (typing, blur-in,
   * slam, bounce...). The "Word animation" setting is then ignored for it,
   * because stacking a second entrance on top looks broken.
   */
  ownWordMotion?: boolean;
  /**
   * True when renderWord draws style.borderWidth itself (strokeShadow). Every
   * other style gets the Outline setting from captionOutlineStyle() on the
   * caption block, so the slider works on all styles.
   */
  ownOutline?: boolean;
  /** The outline is the look itself, so the Outline setting is hidden. */
  fixedOutline?: boolean;
  uppercase?: boolean;
  grouping?: GroupingOptions;
  /** Applied to the style when this template is picked in the panel. */
  defaultStyle: Partial<SubtitleStyle>;
  /** Per-template tunables surfaced as extra sliders (e.g. animation speed). */
  extras?: CaptionExtra[];
  /**
   * The solid box a boxed style always draws, coloured by style.bgColor. Other
   * styles get the optional "Background box" setting (see captionBlockStyle).
   */
  containerStyle?: (style: SubtitleStyle) => React.CSSProperties;
  /**
   * Template draws its own vertical-stack layout (so the shared scaffold must
   * NOT switch the container to flex-column). Podcast does this to keep its
   * emphasis-aware 3-line look; everything else uses the generic column stack.
   */
  selfStacks?: boolean;
  /**
   * The biggest scale a word reaches when it is spoken (spring overshoot
   * included). A CSS scale doesn't push its neighbours away, so without room
   * reserved for it the spoken word grows into the words next to it. See
   * captionWordSpacing().
   */
  activeScale?: number;
  /**
   * The scale the spoken word holds once its pop has settled, when lower than
   * activeScale (1 = the growth is only a brief entrance overshoot).
   * Defaults to activeScale.
   */
  settledScale?: number;
  /**
   * Exact growth curve of the spoken word (fraction bigger, frames since it
   * started), for templates whose pop isn't the usual "grow, then settle".
   */
  growthCurve?: (t: number, fps: number) => number;
  /** Where the word grows from. "left" = transform-origin on its left edge. */
  growFrom?: "center" | "left";
  /** Extra px a word's paint reaches past its box on each side (e.g. a 3D extrusion). */
  spreadPx?: number;
  /**
   * Optional per-block pass that gives every word a layout role (passed back
   * to renderWord as `role`). A word whose role is "big" claims its own line.
   */
  assignRoles?: (words: Pick<CaptionWord, "text" | "highlight" | "accentColor">[]) => string[];
  /**
   * Optional per-block colour pass, run after assignRoles: a colour per word
   * (undefined = the template's normal colour). Overrides nothing the word
   * already carries in accentColor.
   */
  assignAccents?: (words: Pick<CaptionWord, "text" | "accentColor" | "box">[], roles: string[] | undefined) => (string | undefined)[];
  /** Side-placed blocks (smart placement) align toward the frame edge instead of centering. */
  sideAligns?: boolean;
  renderWord: (args: WordRenderArgs) => React.ReactNode;
  /**
   * Draws the whole caption instead of one word at a time, for looks where the
   * words share a layout (rows of different sizes, a box that grows). renderWord
   * and everything built around it (spacing, push, word animation) is then unused.
   */
  renderBlock?: (args: BlockRenderArgs) => React.ReactNode;
}

// --- shared helpers ---------------------------------------------------------

/** 8-direction text outline faked with text-shadow (CSS stroke is unreliable here). */
function strokeShadow(style: SubtitleStyle): string {
  const w = style.borderWidth;
  if (!w || w <= 0) return "";
  const c = style.borderColor;
  return [
    `${w}px 0 0 ${c}`,
    `-${w}px 0 0 ${c}`,
    `0 ${w}px 0 ${c}`,
    `0 -${w}px 0 ${c}`,
    `${w}px ${w}px 0 ${c}`,
    `-${w}px ${w}px 0 ${c}`,
    `${w}px -${w}px 0 ${c}`,
    `-${w}px -${w}px 0 ${c}`,
  ].join(", ");
}

function boxStyle(style: SubtitleStyle): React.CSSProperties {
  if (style.bgOpacity <= 0) return {};
  const alpha = Math.round(style.bgOpacity * 255)
    .toString(16)
    .padStart(2, "0");
  return {
    backgroundColor: `${style.bgColor}${alpha}`,
    borderRadius: 10,
    padding: "8px 18px",
  };
}

/**
 * Resting space between words, plus a little room above/below for a grown
 * word. Only covers what is ALWAYS there: a thick outline or extrusion painted
 * past the word's box. The spoken word growing is handled separately by
 * useWordPush(), which moves its neighbours aside only while it is big, so
 * the line keeps normal spacing at rest.
 */
export function captionWordSpacing(
  template: CaptionTemplate,
  texts: string[],
  style: SubtitleStyle
): { after: number[]; y: number } {
  const fs = style.fontSize;
  const scale = template.activeScale ?? 1;
  const stroke = Math.max(0, style.borderWidth || 0) + (template.spreadPx ?? 0);
  const minSpace = fs * 0.1; // visible space we always want between two outlines
  const gap = fs * 0.28 * (style.wordSpacing ?? 1);
  const extra = Math.max(0, Math.round(2 * stroke + minSpace - gap));
  const after = texts.map((_, i) => (i + 1 < texts.length ? extra : 0));
  // Rows: the grown word's top/bottom reach into the line above/below.
  const y = Math.max(0, Math.round((((scale - 1) / 2) * fs * 0.8 - fs * 0.12) / 2));
  return { after, y };
}

/**
 * How much bigger a word is drawn right now, as a fraction (0.2 = 20% bigger).
 * The spoken word ramps up over its first few frames (matching the templates'
 * quick pop) and a highlighted keyword that stays big counts fully.
 */
export function wordGrowth(
  template: CaptionTemplate,
  isActive: boolean,
  staysBig: boolean,
  frame: number,
  wordStartFrame: number,
  fps = 30
): number {
  const t = frame - wordStartFrame;
  if (template.growthCurve) {
    return isActive && t >= 0 ? Math.max(0, template.growthCurve(t, fps)) : 0;
  }
  const peak = (template.activeScale ?? 1) - 1;
  if (peak <= 0) return 0;
  const settled = Math.min(peak, (template.settledScale ?? template.activeScale ?? 1) - 1);
  if (staysBig && t >= 0 && !isActive) return settled;
  if (!isActive && !staysBig) return 0;
  // quick pop up to the peak, then ease back to where the word stays
  return t <= 3
    ? peak * Math.max(0, t / 3)
    : interpolate(t, [3, 10], [peak, settled], { extrapolateRight: "clamp" });
}

type WordBox = { x: number; cy: number; w: number; h: number };

/**
 * A CSS scale doesn't push the words beside it away, so a spoken word that
 * pops up runs into its neighbours. This measures where each word sits (its
 * normal, unscaled layout) and returns a sideways shift per word: words on
 * the same row as a grown word move away from it by exactly how much it grew
 * on that side. Nothing reflows (a transform, not a margin), so a line never
 * re-wraps mid-caption, and at rest every shift is 0, so spacing stays normal.
 *
 * Attach `ref(i)` to each word's wrapper (an inline-block element).
 */
export function useWordPush(count: number, growth: number[], growFrom: "center" | "left" = "center") {
  const els = React.useRef<(HTMLElement | null)[]>([]);
  const [boxes, setBoxes] = React.useState<(WordBox | null)[]>([]);
  const any = growth.some((g) => g > 0);

  React.useLayoutEffect(() => {
    if (!any) return;
    const next = els.current.slice(0, count).map((el) =>
      el ? { x: el.offsetLeft, cy: el.offsetTop + el.offsetHeight / 2, w: el.offsetWidth, h: el.offsetHeight } : null
    );
    const same =
      next.length === boxes.length &&
      next.every((b, i) => {
        const o = boxes[i];
        return b === o || (b && o && b.x === o.x && b.cy === o.cy && b.w === o.w && b.h === o.h);
      });
    if (!same) setBoxes(next);
  });

  const shifts = growth.map(() => 0);
  if (any) {
    for (let k = 0; k < count; k++) {
      const bk = boxes[k];
      if (!bk || !(growth[k] > 0)) continue;
      // grows evenly both ways, or all to the right when pinned on its left edge
      const push = growFrom === "left" ? growth[k] * bk.w : (growth[k] * bk.w) / 2;
      for (let j = 0; j < count; j++) {
        const bj = boxes[j];
        if (j === k || !bj) continue;
        // same row: centres within half a line of each other
        if (Math.abs(bj.cy - bk.cy) > Math.min(bj.h, bk.h) / 2) continue;
        if (bj.x < bk.x) {
          if (growFrom !== "left") shifts[j] -= push;
        } else shifts[j] += push;
      }
    }
  }
  const ref = (i: number) => (el: HTMLElement | null) => {
    els.current[i] = el;
  };
  return { ref, shifts };
}

// --- classic word (none / pop / karaoke / word-highlight) -------------------

const ClassicWord: React.FC<WordRenderArgs & { animation: SubtitleAnimation }> = ({
  word,
  isActive,
  frame,
  wordStartFrame,
  style,
  fontStack,
  uppercase,
  animation,
}) => {
  let color = isActive ? style.highlightColor : style.fontColor;
  let transform = "";
  // Karaoke pads every word (not just the spoken one) so the pill appearing
  // doesn't push the rest of the line sideways as the highlight moves.
  let extra: React.CSSProperties =
    animation === "karaoke" ? { padding: "0 8px", borderRadius: 6 } : {};
  let glow = "";

  if (isActive) {
    if (animation === "pop") {
      // Quick pop up, then settle back near normal size. (It used to hold at
      // 1.2x for the whole word, which looked stuck.) wordGrowth() pushes the
      // neighbours along nearly the same curve; keep the two in step.
      const t = frame - wordStartFrame;
      const g = t <= 3
        ? 0.2 * Math.max(0, t / 3)
        : interpolate(t, [3, 10], [0.2, 0.04], { extrapolateRight: "clamp", easing: Easing.out(Easing.quad) });
      transform = `scale(${(1 + g).toFixed(3)})`;
    } else if (animation === "karaoke") {
      extra = {
        ...extra,
        backgroundColor: style.highlightColor,
        color: style.bgColor || "#000000",
      };
      color = extra.color as string;
    } else if (animation === "word-highlight") {
      glow = `0 0 14px ${style.highlightColor}, 0 0 28px ${style.highlightColor}66`;
    }
  }

  const stroke = strokeShadow(style);
  const isKaraoke = animation === "karaoke" && isActive;
  const textShadow = isKaraoke
    ? "none"
    : [stroke, glow].filter(Boolean).join(", ") || "none";

  return (
    <span
      style={{
        fontFamily: fontStack,
        fontSize: style.fontSize,
        fontWeight: style.fontWeight ?? 800,
        color,
        textTransform: uppercase ? "uppercase" : "none",
        textShadow,
        transform,
        display: "inline-block",
        ...extra,
      }}
    >
      {word}
    </span>
  );
};

function classicTemplate(
  id: string,
  label: string,
  animation: SubtitleAnimation,
  extra: Partial<SubtitleStyle> = {}
): CaptionTemplate {
  return {
    id,
    label,
    category: "classic",
    grouping: { maxWords: 4, maxChars: 24 },
    // A full preset so picking a classic style yields a clean, predictable look
    // (and resets effect-only fields like the matrix green).
    defaultStyle: {
      template: id,
      animation,
      // Configured animation defaults (visible/editable in Customize). Word stays
      // "none" so the classic word behavior (driven by `animation`) is preserved.
      captionAnimation: "fade-in",
      wordAnimation: "none",
      emojiAnimation: "pop-in",
      fontFamily: "Inter",
      fontSize: 56,
      fontColor: "#FFFFFF",
      highlightColor: "#FFDD00",
      borderColor: "#000000",
      borderWidth: 3,
      bgColor: "#000000",
      bgOpacity: 0,
      ...extra,
    },
    activeScale: animation === "pop" ? 1.2 : 1,
    settledScale: animation === "pop" ? 1.04 : 1,
    renderWord: (args) => <ClassicWord {...args} animation={animation} />,
    ownOutline: true,
  };
}

// --- glitch-rgb -------------------------------------------------------------

const GlitchWord: React.FC<WordRenderArgs> = ({
  word,
  isActive,
  frame,
  fps,
  wordStartFrame,
  style,
  fontStack,
  seed,
  uppercase,
}) => {
  const t = frame - wordStartFrame;
  const dur = Math.round(0.18 * fps);
  const base = "0 4px 14px rgba(0,0,0,0.55)";
  let textShadow = base;
  let transform = "";

  if (isActive && t >= 0 && t < dur) {
    const mag = 5 + random(`${seed}:${frame}:m`) * 7;
    const ty = -(2 + random(`${seed}:${frame}:y`) * 4);
    const skew = (random(`${seed}:${frame}:s`) - 0.5) * 3;
    textShadow = `${mag.toFixed(1)}px 0 #ff003c, ${(-mag).toFixed(1)}px 0 #00e5ff, ${base}`;
    transform = `translateY(${ty.toFixed(1)}px) skewX(${skew.toFixed(1)}deg)`;
  }

  const stroke = strokeShadow(style);
  return (
    <span
      style={{
        fontFamily: fontStack,
        fontSize: style.fontSize,
        fontWeight: style.fontWeight ?? 700,
        letterSpacing: "0.03em",
        textTransform: uppercase ? "uppercase" : "none",
        color: style.fontColor,
        textShadow: stroke ? `${stroke}, ${textShadow}` : textShadow,
        transform,
        display: "inline-block",
      }}
    >
      {word}
    </span>
  );
};

// --- matrix-decode ----------------------------------------------------------

const GLYPHS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789".split("");

function scramble(word: string, seed: number, frame: number, revealCount: number): string {
  // RTL (Arabic, etc.): never scramble. Substituting Latin glyphs and rendering
  // partial words would both garble the text and break Arabic letter-joining.
  if (isRTL(word)) return word;
  // Split by code point so emojis / surrogate pairs aren't sliced in half.
  const chars = Array.from(word);
  let out = "";
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    if (ch === " ") {
      out += " ";
    } else if (i < revealCount) {
      out += ch;
    } else {
      out += GLYPHS[Math.floor(random(`${seed}:${i}:${frame}`) * GLYPHS.length)];
    }
  }
  return out;
}

const MatrixWord: React.FC<WordRenderArgs> = ({
  word,
  frame,
  fps,
  wordStartFrame,
  style,
  fontStack,
  seed,
}) => {
  const t = frame - wordStartFrame;
  const speed = style.effectParams?.decodeSpeed ?? 1;
  const dur = Math.max(1, Math.round((0.28 * fps) / speed));

  // RTL (Arabic) can't be scrambled per-letter (it breaks shaping), so it has no
  // decode animation: keep it hidden until its own timestamp, then show the
  // whole shaped word. Without this, scramble() returns the full RTL word even
  // at t<0, leaking upcoming Arabic words at the block start.
  const rtl = isRTL(word);
  let display: string;
  if (rtl) {
    display = word;
  } else if (t < 0) {
    display = scramble(word, seed, frame, 0);
  } else if (t < dur) {
    const reveal = Math.floor((t / dur) * word.length);
    display = scramble(word, seed, frame, reveal);
  } else {
    display = word;
  }

  const color = style.fontColor || "#00ff41";
  return (
    <span
      style={{
        fontFamily: fontStack,
        fontSize: style.fontSize,
        fontWeight: style.fontWeight ?? 700,
        letterSpacing: "0.04em",
        color,
        textShadow: `0 0 10px ${color}99, 0 0 2px ${color}, 0 3px 10px rgba(0,0,0,0.5)`,
        display: "inline-block",
        whiteSpace: "pre",
        opacity: rtl && t < 0 ? 0 : 1,
      }}
    >
      {display}
    </span>
  );
};

// --- particle-burst ---------------------------------------------------------

const PARTICLE_COLORS = ["#FFD700", "#FF6B6B", "#4ECDC4", "#FFE66D", "#A78BFA", "#22D3EE"];
const NUM_PARTICLES = 8;

const ParticleWord: React.FC<WordRenderArgs> = ({
  word,
  isActive,
  frame,
  fps,
  wordStartFrame,
  style,
  fontStack,
  seed,
  uppercase,
}) => {
  const t = frame - wordStartFrame;
  const s = isActive
    ? spring({
        frame: t,
        fps,
        config: { mass: 0.4, stiffness: 200, damping: 11 },
        durationInFrames: 8,
      })
    : 0;
  const scale = isActive ? interpolate(s, [0, 1], [1, 1.12]) : 1;
  const color = isActive ? style.highlightColor || "#FFD700" : style.fontColor;

  const burst = Math.max(1, Math.round(0.12 * fps));
  const life = Math.round(0.55 * fps);
  const showParticles = t >= 0 && t < burst + life;
  const stroke = strokeShadow(style);

  return (
    <span
      style={{
        position: "relative",
        display: "inline-block",
        fontFamily: fontStack,
        fontSize: style.fontSize,
        fontWeight: style.fontWeight ?? 900,
        letterSpacing: "0.05em",
        textTransform: uppercase ? "uppercase" : "none",
        color,
        opacity: isActive ? 1 : 0.5,
        transform: `scale(${scale})`,
        textShadow: stroke || "0 4px 14px rgba(0,0,0,0.5)",
      }}
    >
      {word}
      {showParticles &&
        Array.from({ length: NUM_PARTICLES }).map((_, i) => {
          const angle =
            (i / NUM_PARTICLES) * Math.PI * 2 + random(`${seed}:p${i}:a`) * 0.8;
          const dist = 50 + random(`${seed}:p${i}:d`) * 90;
          const size = 5 + random(`${seed}:p${i}:s`) * 8;
          const ex = interpolate(t, [0, burst], [0, 1], {
            extrapolateRight: "clamp",
            easing: Easing.out(Easing.cubic),
          });
          const x = Math.cos(angle) * dist * ex;
          const y = -Math.sin(angle) * dist * ex;
          const opacity =
            t < burst
              ? interpolate(t, [0, burst], [0, 1])
              : interpolate(t, [burst, burst + life], [1, 0], {
                  extrapolateRight: "clamp",
                });
          return (
            <span
              key={i}
              style={{
                position: "absolute",
                left: "50%",
                top: "40%",
                width: size,
                height: size,
                borderRadius: "50%",
                backgroundColor: PARTICLE_COLORS[i % PARTICLE_COLORS.length],
                transform: `translate(${x}px, ${y}px)`,
                opacity,
                pointerEvents: "none",
              }}
            />
          );
        })}
    </span>
  );
};

// --- additional HyperFrames ports -------------------------------------------

/** Append an alpha byte to a #rrggbb color; pass others through unchanged. */
function withAlpha(color: string, alpha: number): string {
  if (/^#[0-9a-fA-F]{6}$/.test(color)) {
    return color + Math.round(alpha * 255).toString(16).padStart(2, "0");
  }
  return color;
}

function entrySpring(t: number, fps: number): number {
  return spring({ frame: t, fps, config: { mass: 0.5, stiffness: 200, damping: 12 }, durationInFrames: 10 });
}

// highlight — marker bar sweeps in behind each word as it's spoken
const HighlightWord: React.FC<WordRenderArgs> = ({ word, isActive, isPast, frame, fps, wordStartFrame, style, fontStack, uppercase }) => {
  const on = frame >= wordStartFrame;
  const t = frame - wordStartFrame;
  const scaleX = on ? interpolate(t, [0, Math.max(1, Math.round(0.15 * fps))], [0, 1], { extrapolateRight: "clamp", easing: Easing.out(Easing.cubic) }) : 0;
  const marker = style.highlightColor || "#FFE94E";
  return (
    <span style={{ position: "relative", display: "inline-block", fontFamily: fontStack, fontSize: style.fontSize, fontWeight: style.fontWeight ?? 800, textTransform: uppercase ? "uppercase" : "none", letterSpacing: "0.02em", color: on ? "#141414" : style.fontColor, textShadow: on ? "none" : "0 4px 14px rgba(0,0,0,0.45)", padding: "0 6px" }}>
      <span style={{ position: "absolute", left: 0, top: "8%", bottom: "8%", right: 0, background: marker, borderRadius: 6, transform: `scaleX(${scaleX})`, transformOrigin: "left center", zIndex: 0, opacity: isActive || isPast ? 1 : 0 }} />
      <span style={{ position: "relative", zIndex: 1 }}>{word}</span>
    </span>
  );
};

// gradient-fill — flowing multi-color "Siri" gradient clipped to the text
const SIRI_GRADIENT = "linear-gradient(90deg,#fe9f1b,#f76e49,#ff2063,#fd56cb,#ef7aff,#fe9f1b)";
const GradientFillWord: React.FC<WordRenderArgs> = ({ word, isActive, frame, fps, wordStartFrame, style, fontStack }) => {
  const period = Math.max(1, Math.round(3 * fps));
  const pos = ((frame % period) / period) * 100;
  const scale = isActive ? interpolate(entrySpring(frame - wordStartFrame, fps), [0, 1], [1, 1.08]) : 1;
  return (
    <span style={{ fontFamily: fontStack, fontSize: style.fontSize, fontWeight: style.fontWeight ?? 900, letterSpacing: "0.03em", display: "inline-block", transform: `scale(${scale})`, backgroundImage: SIRI_GRADIENT, backgroundSize: "300% 100%", backgroundPosition: `${pos}% 0`, WebkitBackgroundClip: "text", backgroundClip: "text", WebkitTextFillColor: "transparent", color: "transparent", filter: "drop-shadow(0 4px 12px rgba(0,0,0,0.5))" }}>{word}</span>
  );
};

// neon-glow — dim base, the spoken word ignites with a neon glow
const NeonGlowWord: React.FC<WordRenderArgs> = ({ word, isActive, style, fontStack, uppercase }) => {
  const neon = style.highlightColor || "#00FFF0";
  const color = isActive ? neon : withAlpha(neon, 0.16);
  const glow = isActive ? `0 0 8px ${neon}, 0 0 22px ${neon}, 0 0 44px ${withAlpha(neon, 0.5)}` : "none";
  return <span style={{ fontFamily: fontStack, fontSize: style.fontSize, fontWeight: style.fontWeight ?? 900, textTransform: uppercase ? "uppercase" : "none", letterSpacing: "0.04em", color, textShadow: glow, display: "inline-block" }}>{word}</span>;
};

// neon-accent — white base, each word a punchy assigned accent when spoken
const NEON_ACCENTS = ["#53FF01", "#FF0002", "#FCFF00"];
const NeonAccentWord: React.FC<WordRenderArgs> = ({ word, isActive, frame, fps, wordStartFrame, style, fontStack, seed, uppercase }) => {
  const accent = NEON_ACCENTS[seed % NEON_ACCENTS.length];
  const scale = isActive ? interpolate(entrySpring(frame - wordStartFrame, fps), [0, 1], [1, 1.1]) : 1;
  return <span style={{ fontFamily: fontStack, fontSize: style.fontSize, fontWeight: style.fontWeight ?? 800, textTransform: uppercase ? "uppercase" : "none", display: "inline-block", transform: `scale(${scale})`, color: isActive ? accent : style.fontColor, textShadow: isActive ? `0 0 12px ${withAlpha(accent, 0.6)}` : "0 4px 14px rgba(0,0,0,0.5)" }}>{word}</span>;
};

// weight-shift — thin base, the spoken word swells to a heavy weight (used by Iman Gadzhi)
const WeightShiftWord: React.FC<WordRenderArgs> = ({ word, isActive, frame, fps, wordStartFrame, style, fontStack }) => {
  const scale = isActive ? interpolate(entrySpring(frame - wordStartFrame, fps), [0, 1], [0.96, 1.05]) : 1;
  return <span style={{ fontFamily: fontStack, fontSize: style.fontSize, fontWeight: isActive ? 800 : 300, textTransform: "lowercase", letterSpacing: "-0.03em", display: "inline-block", transform: `scale(${scale})`, color: isActive ? style.highlightColor : style.fontColor, textShadow: "0 2px 6px rgba(0,0,0,0.4)" }}>{word}</span>;
};

// editorial-emphasis — elegant cream serif/sans; spoken word settles + italicizes
const EditorialWord: React.FC<WordRenderArgs> = ({ word, isActive, frame, fps, wordStartFrame, style, fontStack }) => {
  const t = frame - wordStartFrame;
  const scale = isActive ? interpolate(entrySpring(t, fps), [0, 1], [1.12, 1]) : 1;
  return <span style={{ fontFamily: fontStack, fontSize: style.fontSize, fontWeight: isActive ? 700 : 400, fontStyle: isActive ? "italic" : "normal", display: "inline-block", transformOrigin: "0% 100%", transform: `scale(${scale})`, color: isActive ? style.highlightColor : style.fontColor, textShadow: "0 2px 10px rgba(0,0,0,0.45)" }}>{word}</span>;
};

// emoji-pop — chunky stroked words in playful accents, emoji on key words
const EMOJI_ACCENTS = ["#FF76FF", "#FF0002", "#B2F7FF"];
const EMOJI_MAP: Record<string, string> = {
  money: "💰", cash: "💸", fire: "🔥", love: "❤️", best: "🏆", win: "🏆", new: "✨",
  ai: "🤖", big: "💥", huge: "💥", time: "⏰", fast: "⚡", idea: "💡", growth: "📈",
  up: "🚀", boom: "💥", crazy: "🤯", mind: "🧠", deal: "🤝", free: "🎁",
};
const EmojiPopWord: React.FC<WordRenderArgs> = ({ word, isActive, frame, fps, wordStartFrame, style, fontStack, seed, uppercase }) => {
  const scale = isActive ? interpolate(entrySpring(frame - wordStartFrame, fps), [0, 1], [1, 1.14]) : 1;
  const key = word.toLowerCase().replace(/[^a-z]/g, "");
  const emoji = EMOJI_MAP[key];
  // The style's own thin edge, until the Outline setting (captionOutlineStyle)
  // draws a real one behind the letters.
  const stroke = style.borderWidth > 0 ? undefined : `3px ${style.borderColor}`;
  return (
    <span style={{ fontFamily: fontStack, fontSize: style.fontSize, fontWeight: style.fontWeight ?? 900, textTransform: uppercase ? "uppercase" : "none", display: "inline-block", transform: `scale(${scale})`, color: isActive ? EMOJI_ACCENTS[seed % EMOJI_ACCENTS.length] : style.fontColor, WebkitTextStroke: stroke }}>
      {word}
      {emoji ? <span style={{ WebkitTextStroke: "0", marginLeft: "0.18em" }}>{emoji}</span> : null}
    </span>
  );
};

// kinetic-slam — each word slams down into place with an overshoot
const KineticSlamWord: React.FC<WordRenderArgs> = ({ word, isActive, frame, fps, wordStartFrame, style, fontStack, uppercase }) => {
  const t = frame - wordStartFrame;
  const p = spring({ frame: Math.max(0, t), fps, config: { mass: 0.6, stiffness: 200, damping: 9 }, durationInFrames: 16 });
  const y = interpolate(p, [0, 1], [-120, 0]);
  const opacity = t < 0 ? 0 : interpolate(t, [0, Math.max(1, Math.round(0.06 * fps))], [0, 1], { extrapolateRight: "clamp" });
  return <span style={{ fontFamily: fontStack, fontSize: style.fontSize, fontWeight: style.fontWeight ?? 400, textTransform: uppercase ? "uppercase" : "none", display: "inline-block", transform: `translateY(${y}px)`, opacity, color: isActive ? style.highlightColor : style.fontColor, textShadow: "0 6px 18px rgba(0,0,0,0.5)" }}>{word}</span>;
};

// clip-wipe — each word is wiped in from its first letter
const ClipWipeWord: React.FC<WordRenderArgs> = ({ word, isActive, isPast, frame, fps, wordStartFrame, style, fontStack, uppercase }) => {
  const t = frame - wordStartFrame;
  const reveal = t < 0 ? 100 : interpolate(t, [0, Math.max(1, Math.round(0.3 * fps))], [100, 0], { extrapolateRight: "clamp", easing: Easing.out(Easing.cubic) });
  const color = isActive ? style.highlightColor || "#FFD700" : isPast ? "rgba(255,255,255,0.45)" : style.fontColor;
  return <span style={{ fontFamily: fontStack, fontSize: style.fontSize, fontWeight: style.fontWeight ?? 800, textTransform: uppercase ? "uppercase" : "none", display: "inline-block", clipPath: isRTL(word) ? `inset(0 0 0 ${reveal}%)` : `inset(0 ${reveal}% 0 0)`, color, textShadow: "0 4px 14px rgba(0,0,0,0.5)" }}>{word}</span>;
};

// blend-difference — text inverts against the footage via mix-blend-mode
const BlendDifferenceWord: React.FC<WordRenderArgs> = ({ word, isActive, frame, fps, wordStartFrame, style, fontStack, uppercase }) => {
  const scale = isActive ? interpolate(entrySpring(frame - wordStartFrame, fps), [0, 1], [1, 1.08]) : 1;
  return <span style={{ fontFamily: fontStack, fontSize: style.fontSize, fontWeight: style.fontWeight ?? 900, textTransform: uppercase ? "uppercase" : "none", display: "inline-block", transform: `scale(${scale})`, color: "#ffffff", mixBlendMode: "difference" }}>{word}</span>;
};

// texture — warm gradient-filled display type with a fiery glow
const TextureWord: React.FC<WordRenderArgs> = ({ word, isActive, frame, fps, wordStartFrame, style, fontStack, uppercase }) => {
  const t = frame - wordStartFrame;
  const scale = t >= 0 ? interpolate(entrySpring(t, fps), [0, 1], [0.88, 1]) : 0.88;
  const grad = isActive ? "linear-gradient(180deg,#ffe7c2,#ff9d3c)" : "linear-gradient(180deg,#ffd0a0,#ff7a18)";
  return <span style={{ fontFamily: fontStack, fontSize: style.fontSize, fontWeight: style.fontWeight ?? 400, textTransform: uppercase ? "uppercase" : "none", display: "inline-block", transform: `scale(${scale})`, backgroundImage: grad, WebkitBackgroundClip: "text", backgroundClip: "text", WebkitTextFillColor: "transparent", color: "transparent", filter: "drop-shadow(0 4px 24px rgba(255,100,20,0.55))" }}>{word}</span>;
};

// pill-karaoke — gray words darken as spoken, inside a light rounded pill
const PillKaraokeWord: React.FC<WordRenderArgs> = ({ word, isActive, isPast, style, fontStack }) => {
  const spoken = isActive || isPast;
  return <span style={{ fontFamily: fontStack, fontSize: style.fontSize, fontWeight: style.fontWeight ?? 700, textTransform: "lowercase", color: spoken ? style.highlightColor || "#1C1E1D" : style.fontColor || "#A6A6A6", display: "inline-block" }}>{word}</span>;
};

// --- premium "After Effects" styles (hand-animated look) ---------------------

/** Multiply a #rrggbb color toward black by `factor` (0..1). */
function darken(color: string, factor: number): string {
  if (!/^#[0-9a-fA-F]{6}$/.test(color)) return color;
  const ch = (i: number) =>
    Math.max(0, Math.min(255, Math.round(parseInt(color.slice(i, i + 2), 16) * factor)))
      .toString(16)
      .padStart(2, "0");
  return `#${ch(1)}${ch(3)}${ch(5)}`;
}

// extrude-3d — hard isometric 3D block that punches toward camera
const Extrude3DWord: React.FC<WordRenderArgs> = ({ word, isActive, frame, fps, wordStartFrame, style, fontStack, uppercase }) => {
  const t = frame - wordStartFrame;
  let scale = 1, depth = 5, lift = 0;
  if (isActive) {
    const s = spring({ frame: t, fps, config: { mass: 0.6, stiffness: 260, damping: 11 }, durationInFrames: 11 });
    scale = interpolate(s, [0, 1], [0.6, 1]);
    depth = Math.max(0, interpolate(s, [0, 1], [0, 8]));
    lift = interpolate(s, [0, 1], [6, 0]);
  }
  const color = isActive ? style.highlightColor : style.fontColor;
  const ex = darken(color, 0.5);
  const layers: string[] = [];
  for (let i = 1; i <= Math.round(depth); i++) layers.push(`${i}px ${i}px 0 ${ex}`);
  const ts = [...layers, strokeShadow(style)].filter(Boolean).join(", ") || "none";
  return <span style={{ fontFamily: fontStack, fontSize: style.fontSize, fontWeight: style.fontWeight ?? 400, textTransform: uppercase ? "uppercase" : "none", letterSpacing: "0.01em", display: "inline-block", transform: `translateY(${lift.toFixed(2)}px) scale(${scale.toFixed(3)})`, color, textShadow: ts }}>{word}</span>;
};

// whip-blur — word streaks in from the side with directional motion-blur ghosts
const WhipBlurWord: React.FC<WordRenderArgs> = ({ word, isActive, frame, fps, wordStartFrame, style, fontStack, uppercase, rtl }) => {
  const t = frame - wordStartFrame;
  // Whips in from the side the line hasn't reached yet, so it never slides
  // over the word before it.
  const dir = rtl ? -1 : 1;
  const e = interpolate(t, [0, Math.max(1, Math.round(0.23 * fps))], [0, 1], { extrapolateLeft: "clamp", extrapolateRight: "clamp", easing: Easing.out(Easing.cubic) });
  const x = interpolate(e, [0, 1], [dir * 90, 0]);
  const color = isActive ? style.highlightColor : style.fontColor;
  const tt: React.CSSProperties["textTransform"] = uppercase ? "uppercase" : "none";
  return (
    <span style={{ position: "relative", display: "inline-block", transform: `translateX(${x.toFixed(1)}px) scaleX(${(1 + (1 - e) * 0.18).toFixed(3)})`, transformOrigin: rtl ? "right center" : "left center", opacity: t < 0 ? 0 : 1 }}>
      {e < 1 && [1, 2, 3].map((k) => (
        <span key={k} style={{ position: "absolute", left: 0, top: 0, fontFamily: fontStack, fontSize: style.fontSize, fontWeight: style.fontWeight ?? 800, textTransform: tt, color, opacity: (1 - e) * (0.35 / k), filter: `blur(${((1 - e) * 4).toFixed(1)}px)`, transform: `translateX(${(dir * 14 * k).toFixed(0)}px)`, pointerEvents: "none" }}>{word}</span>
      ))}
      <span style={{ fontFamily: fontStack, fontSize: style.fontSize, fontWeight: style.fontWeight ?? 800, textTransform: tt, color, textShadow: strokeShadow(style) || "0 3px 10px rgba(0,0,0,0.5)", display: "inline-block" }}>{word}</span>
    </span>
  );
};

// zoom-rush — word rushes from oversize+blurred to crisp with chromatic fringe
const ZOOM_RUSH_FROM = 1.35;
function zoomRushEase(t: number, fps: number): number {
  return interpolate(t, [0, Math.max(1, Math.round(0.2 * fps))], [0, 1], { extrapolateLeft: "clamp", extrapolateRight: "clamp", easing: Easing.out(Easing.cubic) });
}
const ZoomRushWord: React.FC<WordRenderArgs> = ({ word, isActive, frame, fps, wordStartFrame, style, fontStack, uppercase }) => {
  const t = frame - wordStartFrame;
  const e = zoomRushEase(t, fps);
  // Starts 1.35x (was 1.9x, which covered the words beside it). The template's
  // growthCurve uses the same numbers, so its neighbours slide aside meanwhile.
  const scale = interpolate(e, [0, 1], [ZOOM_RUSH_FROM, 1]) * (isActive ? 1.06 : 1);
  const fadeIn = interpolate(t, [0, Math.max(1, Math.round(0.08 * fps))], [0, 1], { extrapolateLeft: "clamp", extrapolateRight: "clamp" });
  const blurPx = interpolate(e, [0, 1], [10, 0]);
  const split = (1 - e) * 8;
  const color = isActive ? style.highlightColor : style.fontColor;
  const frontFilter = isActive ? `blur(${blurPx.toFixed(1)}px) drop-shadow(0 0 10px ${color})` : `blur(${blurPx.toFixed(1)}px)`;
  return (
    <span style={{ position: "relative", display: "inline-block", transform: `scale(${scale.toFixed(3)})`, opacity: fadeIn }}>
      {e < 1 && (
        <>
          <span style={{ position: "absolute", left: 0, top: 0, fontFamily: fontStack, fontWeight: style.fontWeight ?? 400, fontSize: style.fontSize, textTransform: uppercase ? "uppercase" : "none", color: "#FF0044", mixBlendMode: "screen", transform: `translateX(${(-split).toFixed(1)}px)` }}>{word}</span>
          <span style={{ position: "absolute", left: 0, top: 0, fontFamily: fontStack, fontWeight: style.fontWeight ?? 400, fontSize: style.fontSize, textTransform: uppercase ? "uppercase" : "none", color: "#00E5FF", mixBlendMode: "screen", transform: `translateX(${split.toFixed(1)}px)` }}>{word}</span>
        </>
      )}
      <span style={{ fontFamily: fontStack, fontWeight: style.fontWeight ?? 400, fontSize: style.fontSize, textTransform: uppercase ? "uppercase" : "none", color, filter: frontFilter, textShadow: strokeShadow(style) || "0 3px 10px rgba(0,0,0,0.5)", display: "inline-block" }}>{word}</span>
    </span>
  );
};

// squash-pop — liquid squash & stretch cartoon physics on entry
const SquashPopWord: React.FC<WordRenderArgs> = ({ word, isActive, frame, fps, wordStartFrame, style, fontStack }) => {
  const t = frame - wordStartFrame;
  const s = t < 0 ? 0 : spring({ frame: t, fps, config: { mass: 0.45, stiffness: 240, damping: 9 }, durationInFrames: 14 });
  const scaleY = interpolate(s, [0, 0.5, 1], [1.35, 0.82, 1]) + (isActive ? Math.sin(t / 3) * 0.02 : 0);
  const scaleX = interpolate(s, [0, 0.5, 1], [0.7, 1.18, 1]);
  const opacity = t < 0 ? 0 : interpolate(t, [0, 2], [0, 1], { extrapolateRight: "clamp" });
  return <span style={{ fontFamily: fontStack, fontSize: style.fontSize, fontWeight: style.fontWeight ?? 800, display: "inline-block", transformOrigin: "center bottom", transform: `scale(${scaleX.toFixed(3)}, ${scaleY.toFixed(3)})`, opacity, color: isActive ? style.highlightColor : style.fontColor, textShadow: strokeShadow(style) || "0 3px 10px rgba(0,0,0,0.5)" }}>{word}</span>;
};

// chrome-shine — metallic gradient with a specular highlight that sweeps across
const ChromeShineWord: React.FC<WordRenderArgs> = ({ word, frame, fps, wordStartFrame, style, fontStack, uppercase }) => {
  const t = frame - wordStartFrame;
  const intro = t < 0 ? 0 : spring({ frame: t, fps, config: { mass: 0.5, stiffness: 200, damping: 12 }, durationInFrames: 9 });
  const y = interpolate(intro, [0, 1], [-24, 0]);
  const sc = interpolate(intro, [0, 1], [1.08, 1]);
  const pos = interpolate(t, [0, Math.max(1, Math.round(0.6 * fps))], [-120, 220], { extrapolateLeft: "clamp", extrapolateRight: "clamp" });
  return <span style={{ fontFamily: fontStack, fontSize: style.fontSize, fontWeight: style.fontWeight ?? 400, textTransform: uppercase ? "uppercase" : "none", display: "inline-block", transform: `translateY(${y.toFixed(1)}px) scale(${sc.toFixed(3)})`, opacity: t < 0 ? 0 : 1, backgroundImage: "linear-gradient(110deg,#7a7a7a 0%,#ffffff 42%,#e9e9e9 50%,#8f8f8f 58%,#ffffff 100%)", backgroundSize: "250% 100%", backgroundPosition: `${pos.toFixed(0)}% 0`, WebkitBackgroundClip: "text", backgroundClip: "text", WebkitTextFillColor: "transparent", color: "transparent", WebkitTextStroke: `${Math.max(1, style.borderWidth || 2)}px ${style.borderColor || "#111111"}`, filter: "drop-shadow(0 3px 6px rgba(0,0,0,0.5))" }}>{word}</span>;
};

// apple — Apple keynote/marketing style: each word blur-fades up into place
const AppleWord: React.FC<WordRenderArgs> = ({ word, isActive, frame, fps, wordStartFrame, style, fontStack }) => {
  const t = frame - wordStartFrame;
  const e = interpolate(t, [0, Math.max(1, Math.round(0.45 * fps))], [0, 1], { extrapolateLeft: "clamp", extrapolateRight: "clamp", easing: Easing.out(Easing.cubic) });
  const blur = (1 - e) * 10;
  const ty = (1 - e) * 14;
  const scale = interpolate(e, [0, 1], [0.96, 1]);
  return <span style={{ fontFamily: fontStack, fontSize: style.fontSize, fontWeight: style.fontWeight ?? 600, letterSpacing: "-0.02em", display: "inline-block", opacity: e, filter: blur > 0.1 ? `blur(${blur.toFixed(1)}px)` : "none", transform: `translateY(${ty.toFixed(1)}px) scale(${scale.toFixed(3)})`, color: isActive ? style.highlightColor : style.fontColor, textShadow: strokeShadow(style) || "0 2px 12px rgba(0,0,0,0.45)" }}>{word}</span>;
};

// --- trending viral styles (TikTok/Reels/Shorts 2026) -----------------------

// hormozi — Montserrat Black all-caps, thick outline, spoken word pops in color
const HormoziWord: React.FC<WordRenderArgs> = ({ word, isActive, frame, fps, wordStartFrame, style, fontStack, uppercase }) => {
  const t = frame - wordStartFrame;
  const s = isActive ? spring({ frame: t, fps, config: { mass: 0.5, stiffness: 200, damping: 11 }, durationInFrames: 9 }) : 0;
  const scale = isActive ? interpolate(s, [0, 1], [1, 1.16]) : 1;
  const rot = isActive ? interpolate(s, [0, 1], [-5, 0]) : 0;
  const stroke = strokeShadow(style);
  return <span style={{ fontFamily: fontStack, fontSize: style.fontSize, fontWeight: style.fontWeight ?? 900, textTransform: uppercase ? "uppercase" : "none", letterSpacing: "-0.01em", display: "inline-block", transform: `scale(${scale}) rotate(${rot}deg)`, color: isActive ? style.highlightColor : style.fontColor, textShadow: stroke || "0 4px 14px rgba(0,0,0,0.6)" }}>{word}</span>;
};

// tiktok-bounce — each word bounces into place as it's spoken (TikTok native)
const TikTokBounceWord: React.FC<WordRenderArgs> = ({ word, isActive, frame, fps, wordStartFrame, style, fontStack, uppercase }) => {
  const t = frame - wordStartFrame;
  const shown = t >= 0;
  const p = shown ? spring({ frame: t, fps, config: { mass: 0.4, stiffness: 220, damping: 10 }, durationInFrames: 12 }) : 0;
  const scale = shown ? interpolate(p, [0, 1], [0.3, 1]) : 0;
  const stroke = strokeShadow(style);
  return <span style={{ fontFamily: fontStack, fontSize: style.fontSize, fontWeight: style.fontWeight ?? 800, textTransform: uppercase ? "uppercase" : "none", display: "inline-block", opacity: shown ? 1 : 0, transform: `scale(${scale})`, color: isActive ? style.highlightColor : style.fontColor, textShadow: stroke || "0 3px 10px rgba(0,0,0,0.5)" }}>{word}</span>;
};

// typewriter — characters type out per word with a blinking cursor
const TypewriterWord: React.FC<WordRenderArgs> = ({ word, isActive, frame, fps, wordStartFrame, wordEndFrame, style, fontStack }) => {
  const t = frame - wordStartFrame;
  // hidden words keep the cursor's space too, so the line width never changes
  if (t < 0) return <span style={{ fontFamily: fontStack, fontSize: style.fontSize, fontWeight: style.fontWeight ?? 700, opacity: 0, display: "inline-block" }}>{word}<span style={{ fontWeight: 400 }}>|</span></span>;
  const dur = Math.max(1, wordEndFrame - wordStartFrame);
  const speed = style.effectParams?.typeSpeed ?? 1;
  // Split by code point so emojis / surrogate pairs aren't sliced in half.
  const chars = Array.from(word);
  // RTL: reveal the whole word at once. A partial Arabic word would render as
  // disconnected, isolated letters (broken contextual shaping).
  const shown = isRTL(word)
    ? chars.length
    : Math.min(chars.length, Math.floor((t / dur) * chars.length * speed) + 1);
  const blink = Math.floor(frame / Math.max(1, Math.round(0.4 * fps))) % 2 === 0;
  return (
    <span style={{ fontFamily: fontStack, fontSize: style.fontSize, fontWeight: style.fontWeight ?? 700, display: "inline-block", color: isActive ? style.highlightColor : style.fontColor, textShadow: "0 3px 10px rgba(0,0,0,0.5)" }}>
      {chars.slice(0, shown).join("")}
      {/* cursor and untyped letters keep their space so the line never shifts */}
      <span style={{ opacity: isActive ? (blink ? 1 : 0.15) : 0, fontWeight: 400 }}>|</span>
      <span style={{ visibility: "hidden" }}>{chars.slice(shown).join("")}</span>
    </span>
  );
};

// mrbeast — chunky rounded type, big bouncy pop, vibrant per-word color + wiggle
// White words, the spoken one in MrBeast yellow or green (his captions stick
// to these two; the old rainbow palette didn't match his videos).
const MRBEAST_PALETTE = ["#FFE000", "#2BFF5B"];
const MrBeastWord: React.FC<WordRenderArgs> = ({ word, isActive, frame, fps, wordStartFrame, style, fontStack, seed, uppercase }) => {
  const t = frame - wordStartFrame;
  const s = isActive ? spring({ frame: t, fps, config: { mass: 0.45, stiffness: 240, damping: 9 }, durationInFrames: 9 }) : 0;
  const scale = isActive ? interpolate(s, [0, 1], [1, 1.22]) : 1;
  const wiggle = isActive ? Math.sin((t / fps) * 22) * 2 : 0;
  const stroke = strokeShadow(style);
  return <span style={{ fontFamily: fontStack, fontSize: style.fontSize, fontWeight: style.fontWeight ?? 900, textTransform: uppercase ? "uppercase" : "none", display: "inline-block", transform: `scale(${scale}) rotate(${wiggle.toFixed(2)}deg)`, color: isActive ? MRBEAST_PALETTE[seed % MRBEAST_PALETTE.length] : style.fontColor, textShadow: [stroke, "0 7px 0 rgba(0,0,0,0.85)"].filter(Boolean).join(", ") }}>{word}</span>;
};

// dynamic-minimal — the 2026 "minimalism" meta: clean, no outline, subtle emphasis
const MinimalWord: React.FC<WordRenderArgs> = ({ word, isActive, frame, fps, wordStartFrame, style, fontStack }) => {
  const t = frame - wordStartFrame;
  const s = isActive ? spring({ frame: t, fps, config: { mass: 0.5, stiffness: 200, damping: 14 }, durationInFrames: 8 }) : 0;
  const scale = isActive ? interpolate(s, [0, 1], [1, 1.06]) : 1;
  return <span style={{ fontFamily: fontStack, fontSize: style.fontSize, fontWeight: isActive ? 800 : 600, display: "inline-block", transform: `scale(${scale})`, color: isActive ? style.highlightColor : style.fontColor, textShadow: "0 2px 8px rgba(0,0,0,0.45)" }}>{word}</span>;
};

// subtitle — TV / Netflix-style subtitles: the whole line at once, plain white
// with a thin black edge, nothing lights up. Made for translated clips, where
// the words on screen aren't the words being spoken, so there is nothing to
// time a highlight to. Up to two lines of ~42 characters (translate.py rules).
const SubtitleWord: React.FC<WordRenderArgs> = ({ word, style, fontStack, uppercase }) => (
  <span style={{ fontFamily: fontStack, fontSize: style.fontSize, fontWeight: style.fontWeight ?? 600, display: "inline-block", color: style.fontColor, textTransform: uppercase ? "uppercase" : "none", // Soft shadow only on bare text; on a background box it just muddies the letters.
textShadow: style.bgOpacity > 0 ? "none" : "0 2px 6px rgba(0,0,0,0.6)" }}>{word}</span>
);

// podcast — minimal viral podcast edit (SF-Pro-style): the key word is big and
// bold, the rest small; every word fades + slides up into place as it's spoken,
// over a duplicated drop shadow. Reverse-engineered from the "minimal text
// animation" Premiere tutorial. Emphasis word = block's highlighted/longest word.
const PodcastWord: React.FC<WordRenderArgs> = ({ word, isEmphasis, frame, fps, wordStartFrame, style, fontStack, uppercase }) => {
  const t = frame - wordStartFrame;
  // snappy bouncy pop on the word's timestamp (≈ GSAP back.out(1.7), ~0.15s):
  // a short spring with low damping overshoots past 1 then settles.
  const shown = t >= 0;
  const p = shown
    ? spring({ frame: t, fps, config: { mass: 0.5, stiffness: 220, damping: 10 }, durationInFrames: Math.max(1, Math.round(0.18 * fps)) })
    : 0;
  const scale = shown ? interpolate(p, [0, 1], [0.7, 1]) : 0.7;
  const opacity = shown ? interpolate(t, [0, Math.max(1, Math.round(0.05 * fps))], [0, 1], { extrapolateRight: "clamp" }) : 0;
  const size = isEmphasis ? style.fontSize : style.fontSize * 0.52;
  // duplicated drop shadow for the bold "pop" the tutorial calls out
  const shadow = "0 2px 7px rgba(0,0,0,0.55), 0 5px 18px rgba(0,0,0,0.45)";
  return (
    <span
      style={{
        // Vertical stack (default): the emphasis word claims a full flex row so
        // the others wrap above/below it — the reference's stacked layout (e.g.
        // giving / SPACE / to each other). Horizontal: everything flows on one
        // wrapped line. Toggled per-clip via style.verticalStack.
        flexBasis: isEmphasis && style.verticalStack !== false ? "100%" : "auto",
        textAlign: "center",
        fontFamily: fontStack,
        fontSize: size,
        fontWeight: isEmphasis ? 800 : 700,
        textTransform: uppercase ? "uppercase" : "none",
        lineHeight: 1,
        letterSpacing: "-0.01em",
        display: "inline-block",
        opacity,
        transform: `scale(${scale.toFixed(3)})`,
        color: isEmphasis ? style.highlightColor || style.fontColor : style.fontColor,
        textShadow: shadow,
      }}
    >
      {word}
    </span>
  );
};

// doac — Diary-of-a-CEO trailer captions, ported from the Imran HyperFrames
// build (the look the user signed off on). Captions are graphic design, not
// subtitles: each block is a small stack that mixes three typefaces —
//   lead: small Montserrat 800, sentence case — the run-up words ("you've already had")
//   big:  huge Anton caps on its own line — the power word ("THREE", "ZERO"),
//         in its emotion colour when it is the moment's accent word
//   tail: Playfair Display italic — the words after the punch ("to anyone.")
// Every word resolves in on its own timestamp (fade + rise + de-blur, 0.28s,
// power3.out) and the whole block blurs out over its last 0.14s. No box, no
// darkening of the footage: a soft shadow hugs the letters only.
const DOAC_SHADOW = "0 0 3px rgba(0,0,0,.5), 0 2px 10px rgba(0,0,0,.75), 0 0 34px rgba(0,0,0,.55)";

function doacRoles(words: Pick<CaptionWord, "text" | "highlight" | "accentColor">[]): string[] {
  const core = (t: string) => t.replace(/[^\p{L}\p{N}$%]/gu, "");
  let big = words.flatMap((w, i) => (w.highlight === true || w.accentColor ? [i] : []));
  if (big.length === 0) {
    // No keyword marked: promote the most striking word — a number, else the
    // longest real word of 6+ letters. Blocks of small talk get no big word.
    let best = -1;
    let score = 0;
    words.forEach((w, i) => {
      const c = core(w.text);
      const sc = /\d/.test(c) ? 100 : c.length >= 6 && !CAPTION_STOPWORDS.has(c.toLowerCase()) ? c.length : 0;
      if (sc > score) { score = sc; best = i; }
    });
    if (best >= 0) big = [best];
  }
  if (big.length === 0) {
    // lead-in in sans, the final word as the italic punch ("build the / store")
    return words.map((_, i) => (i === words.length - 1 ? "tail" : "lead"));
  }
  // Every big word takes its own row, and a tall stack climbs over the speaker's
  // mouth. Demote the weakest (no colour first, then the shortest) until it fits.
  // ponytail: counts rows in font sizes; a run that wraps onto two rows counts once.
  const rows = () => big.reduce((h, b, k) => h + 0.95 + (b > (k ? big[k - 1] + 1 : 0) ? (k ? 0.59 : 0.34) : 0), 0)
    + (big[big.length - 1] < words.length - 1 ? 0.59 : 0);
  const weight = (i: number) => (words[i].accentColor ? 100 : 0) + core(words[i].text).length;
  while (big.length > 1 && rows() > 2.6) {
    const weakest = big.reduce((a, b) => (weight(b) <= weight(a) ? b : a));
    big = big.filter((i) => i !== weakest);
  }
  const first = big[0];
  const last = big[big.length - 1];
  const after = words.length - 1 - last;
  return words.map((_, i) => {
    if (big.includes(i)) return "big";
    if (i > last) return after <= 3 ? "tail" : "lead";
    return i < first ? "lead" : "tail";
  });
}

// Colour by meaning, in almost every block (DOAC sheets colour a word nearly
// every time: red "HATE", yellow "AI", green "RESULTS"). Red = danger, loss,
// negatives, pushback; green = money, results, wins; pink = love, family;
// yellow = the topic word, names, numbers, emphasis. Word lists mirror the
// doac-podcast-trailer skill's captions.py.
export const DOAC_COLORS = { red: "#FF2B2B", green: "#3EE06E", yellow: "#FFD21F", pink: "#FF7AC6" };
const DOAC_RED = new Set(
  "not no never nothing nobody zero lose losing lost loss fail failed failing failure hate hated wrong worst waste wasting wasted risk risky broke broken banned ban scam dead die dying death fear scared afraid stop quit lie lies fake greed ego debt fired crash war danger dangerous problem problems less can't don't won't isn't aren't shouldn't bad hard struggle pain poor burning burn replaced replace angry mistake mistakes".split(" ")
);
const DOAC_GREEN = new Set(
  "money millionaire millionaires rich wealth wealthy profit profits profitable win winning won success successful results growth grow grew more free best better sold selling sales revenue income paid earn earning earned yes good great solution solutions help works worked working opportunity freedom invest investment asset".split(" ")
);
const DOAC_PINK = new Set("love loved loving heart family wife husband kids children mother father mum mom dad beautiful".split(" "));

function doacMood(text: string): string | undefined {
  const c = text.toLowerCase().replace(/’/g, "'").replace(/[^\p{L}\p{N}'$%-]/gu, "").replace(/^'+|'+$/g, "");
  if (DOAC_RED.has(c)) return DOAC_COLORS.red;
  if (DOAC_GREEN.has(c)) return DOAC_COLORS.green;
  if (DOAC_PINK.has(c)) return DOAC_COLORS.pink;
  return undefined;
}

/** One or two coloured words per block: meaning words first (any role, so a
 *  small red "not" counts), else the big word in yellow. A block with neither
 *  (a quiet setup line) stays white, which keeps the colour meaningful. */
function doacAccents(words: Pick<CaptionWord, "text" | "accentColor" | "box">[], roles: string[] | undefined): (string | undefined)[] {
  const out: (string | undefined)[] = words.map(() => undefined);
  let used = words.filter((w) => w.accentColor || w.box).length;
  const bigs = (roles ?? []).flatMap((r, i) => (r === "big" ? [i] : []));
  const order = [...bigs, ...words.map((_, i) => i).filter((i) => !bigs.includes(i))];
  for (const i of order) {
    if (used >= 2) break;
    if (words[i].accentColor || words[i].box) continue;
    const mood = doacMood(words[i].text);
    if (mood) { out[i] = mood; used += 1; }
  }
  if (used === 0 && bigs.length) out[bigs[0]] = DOAC_COLORS.yellow;
  return out;
}

const DoACWord: React.FC<WordRenderArgs> = ({ word, role, isEmphasis, frame, fps, wordStartFrame, style, accentColor, box, blockDurationFrames }) => {
  const r = role ?? (isEmphasis ? "big" : "lead");
  const t = frame - wordStartFrame;
  const inFrames = Math.max(1, Math.round(0.28 * fps));
  const p = t < 0 ? 0 : interpolate(t, [0, inFrames], [0, 1], { extrapolateRight: "clamp", easing: Easing.out(Easing.cubic) });
  const outFrames = Math.max(1, Math.round(0.14 * fps));
  const exit = blockDurationFrames && blockDurationFrames > outFrames * 2
    ? interpolate(frame, [blockDurationFrames - outFrames, blockDurationFrames], [0, 1], { extrapolateLeft: "clamp", extrapolateRight: "clamp", easing: Easing.in(Easing.quad) })
    : 0;
  const base = style.fontSize;
  const letters = word.replace(/[^\p{L}\p{N}]/gu, "").length;
  let fontSize: number;
  let typeface: React.CSSProperties;
  if (r === "big") {
    // Anton caps are ~0.47em wide: shrink long words so one line still fits.
    fontSize = base * Math.max(0.55, Math.min(1, 9 / Math.max(letters, 1)));
    typeface = { fontFamily: "'Anton', Impact, sans-serif", fontWeight: 400, textTransform: "uppercase", lineHeight: 0.95, letterSpacing: "0.005em" };
  } else if (r === "tail") {
    fontSize = base * 0.56;
    typeface = { fontFamily: "'Playfair Display', Georgia, serif", fontStyle: "italic", fontWeight: 600, lineHeight: 1.05 };
  } else {
    fontSize = base * 0.31;
    typeface = { fontFamily: "'Montserrat', system-ui, sans-serif", fontWeight: 800, letterSpacing: "-0.01em", lineHeight: 1.1 };
  }
  const color = box ? "#FFFFFF" : accentColor ?? (r === "big" ? style.highlightColor || style.fontColor : style.fontColor);
  const glow = accentColor && !box && r === "big" ? `, 0 0 40px ${withAlpha(accentColor, 0.4)}` : "";
  // Painted on an inner span: the outer one fills the whole line for a big word.
  const boxStyle: React.CSSProperties | null = box
    ? { display: "inline-block", backgroundColor: DOAC_COLORS.red, padding: "0 0.14em", borderRadius: "0.06em", textShadow: "none", boxShadow: "0 4px 18px rgba(0,0,0,.45)" }
    : null;
  return (
    <span
      style={{
        ...typeface,
        fontSize,
        display: "inline-block",
        // a big word takes its own line; lead/tail runs flow and wrap around it
        flexBasis: r === "big" ? "100%" : "auto",
        textAlign: "inherit",
        color,
        opacity: p * (1 - exit),
        transform: `translateY(${((1 - p) * base * 0.1).toFixed(2)}px) scale(${(1.12 - 0.12 * p).toFixed(3)})`,
        filter: `blur(${(14 * (1 - p) + 10 * exit).toFixed(2)}px)`,
        textShadow: DOAC_SHADOW + glow,
      }}
    >
      {boxStyle ? <span style={boxStyle}>{word}</span> : word}
    </span>
  );
};

// --- creator styles (2026 short-form) ---------------------------------------

// devin — Devin Jatho look: Montserrat ExtraBold caps that gently float; the
// spoken word lights up in one of three soft pastel colors with a matching glow.
const DEVIN_COLORS = ["#BFF4FF", "#FFF4A3", "#C9FFC2"];
const DevinWord: React.FC<WordRenderArgs> = ({ word, isActive, isPast, frame, fps, wordStartFrame, style, fontStack, seed, uppercase }) => {
  const t = frame - wordStartFrame;
  const float = Math.sin((frame / fps) * 2 + seed) * 4;
  const scale = isActive ? interpolate(entrySpring(t, fps), [0, 1], [1, 1.06]) : 1;
  const accent = DEVIN_COLORS[seed % DEVIN_COLORS.length];
  const color = isActive ? accent : style.fontColor;
  const glow = isActive
    ? `0 0 14px ${withAlpha(accent, 0.85)}, 0 0 34px ${withAlpha(accent, 0.45)}, 0 3px 10px rgba(0,0,0,0.5)`
    : `0 0 12px rgba(255,255,255,${isPast ? 0.35 : 0.2}), 0 3px 10px rgba(0,0,0,0.55)`;
  return <span style={{ fontFamily: fontStack, fontSize: style.fontSize, fontWeight: style.fontWeight ?? 800, textTransform: uppercase ? "uppercase" : "none", letterSpacing: "0.01em", display: "inline-block", transform: `translateY(${float.toFixed(2)}px) scale(${scale.toFixed(3)})`, color, textShadow: glow }}>{word}</span>;
};

// one-word — one giant word on screen at a time, punching in as it's said
const OneWordWord: React.FC<WordRenderArgs> = ({ word, frame, fps, wordStartFrame, style, fontStack, uppercase }) => {
  const t = frame - wordStartFrame;
  const p = t >= 0 ? spring({ frame: t, fps, config: { mass: 0.5, stiffness: 260, damping: 13 }, durationInFrames: 10 }) : 0;
  const scale = interpolate(p, [0, 1], [0.55, 1]);
  const stroke = strokeShadow(style);
  return <span style={{ fontFamily: fontStack, fontSize: style.fontSize, fontWeight: style.fontWeight ?? 900, textTransform: uppercase ? "uppercase" : "none", letterSpacing: "-0.01em", lineHeight: 1, display: "inline-block", opacity: t >= 0 ? 1 : 0, transform: `scale(${scale.toFixed(3)})`, color: style.fontColor, textShadow: [stroke, "0 8px 24px rgba(0,0,0,0.55)"].filter(Boolean).join(", ") }}>{word}</span>;
};

// serif-mix — clean sans line where the key word switches to a big italic
// serif (the "aesthetic" IG / podcast look). Words brighten as they're said.
const SERIF_STACK = "'Instrument Serif', Georgia, serif";
const SerifMixWord: React.FC<WordRenderArgs> = ({ word, isEmphasis, frame, fps, wordStartFrame, style, fontStack }) => {
  const t = frame - wordStartFrame;
  const e = interpolate(t, [0, Math.max(1, Math.round(0.2 * fps))], [0, 1], { extrapolateLeft: "clamp", extrapolateRight: "clamp", easing: Easing.out(Easing.cubic) });
  const opacity = 0.35 + 0.65 * e;
  const lift = (1 - e) * 6;
  const shadow = "0 2px 12px rgba(0,0,0,0.5)";
  if (isEmphasis) {
    return <span style={{ fontFamily: SERIF_STACK, fontSize: Math.round(style.fontSize * 1.35), fontWeight: 400, fontStyle: "italic", lineHeight: 1, letterSpacing: "-0.01em", padding: "0 0.08em", display: "inline-block", opacity, transform: `translateY(${lift.toFixed(2)}px)`, color: style.highlightColor, textShadow: shadow }}>{word}</span>;
  }
  return <span style={{ fontFamily: fontStack, fontSize: style.fontSize, fontWeight: style.fontWeight ?? 600, letterSpacing: "-0.02em", display: "inline-block", opacity, transform: `translateY(${lift.toFixed(2)}px)`, color: style.fontColor, textShadow: shadow }}>{word}</span>;
};

// outline-fill — hollow outlined words that fill in solid as they're spoken
const OutlineFillWord: React.FC<WordRenderArgs> = ({ word, isActive, isPast, frame, fps, wordStartFrame, style, fontStack, uppercase }) => {
  const t = frame - wordStartFrame;
  const scale = isActive ? interpolate(entrySpring(t, fps), [0, 1], [1, 1.06]) : 1;
  const line = style.fontColor || "#FFFFFF";
  const fill = isActive ? style.highlightColor : isPast ? line : "transparent";
  return <span style={{ fontFamily: fontStack, fontSize: style.fontSize, fontWeight: style.fontWeight ?? 400, textTransform: uppercase ? "uppercase" : "none", letterSpacing: "0.02em", display: "inline-block", transform: `scale(${scale.toFixed(3)})`, color: fill, WebkitTextFillColor: fill, WebkitTextStroke: `${Math.max(1.5, style.fontSize / 34).toFixed(1)}px ${isActive ? style.highlightColor : line}`, filter: "drop-shadow(0 4px 12px rgba(0,0,0,0.55))" }}>{word}</span>;
};

// --- Filmscribe-inspired styles ---------------------------------------------

// aura — rounded lowercase type wrapped in a big soft white halo (dreamy)
const AuraWord: React.FC<WordRenderArgs> = ({ word, isActive, frame, fps, wordStartFrame, style, fontStack }) => {
  const t = frame - wordStartFrame;
  const lit = isActive ? interpolate(t, [0, Math.max(1, Math.round(0.15 * fps))], [0.6, 1], { extrapolateLeft: "clamp", extrapolateRight: "clamp" }) : 0.6;
  const halo = style.highlightColor || "#FFFFFF";
  return <span style={{ fontFamily: fontStack, fontSize: style.fontSize, fontWeight: style.fontWeight ?? 800, textTransform: "lowercase", letterSpacing: "0.01em", display: "inline-block", color: style.fontColor, textShadow: `0 0 ${Math.round(8 * lit)}px ${withAlpha(halo, lit)}, 0 0 ${Math.round(24 * lit)}px ${withAlpha(halo, 0.85 * lit)}, 0 0 ${Math.round(56 * lit)}px ${withAlpha(halo, 0.6 * lit)}, 0 0 ${Math.round(100 * lit)}px ${withAlpha(halo, 0.35 * lit)}` }}>{word}</span>;
};

// champagne — cream serif; a golden line grows under each word as it's said
const ChampagneWord: React.FC<WordRenderArgs> = ({ word, frame, fps, wordStartFrame, style, fontStack }) => {
  const t = frame - wordStartFrame;
  const grow = interpolate(t, [0, Math.max(1, Math.round(0.25 * fps))], [0, 1], { extrapolateLeft: "clamp", extrapolateRight: "clamp", easing: Easing.out(Easing.cubic) });
  const gold = style.highlightColor || "#E9C46A";
  return (
    <span style={{ position: "relative", display: "inline-block", fontFamily: fontStack, fontSize: style.fontSize, fontWeight: style.fontWeight ?? 600, color: style.fontColor, textShadow: "0 2px 12px rgba(0,0,0,0.5)" }}>
      {word}
      <span style={{ position: "absolute", left: 0, right: 0, bottom: "-0.02em", height: Math.max(2, Math.round(style.fontSize / 22)), borderRadius: 2, background: gold, transform: `scaleX(${grow.toFixed(3)})`, transformOrigin: "left center", boxShadow: "0 1px 4px rgba(0,0,0,0.35)" }} />
    </span>
  );
};

// arcade — pixel letters typed in like an old game, yellow-to-red fill
const ARCADE_FILL = "linear-gradient(180deg, #FFF36B 0%, #FFC21A 45%, #FF6A1A 75%, #E8231C 100%)";
const ArcadeWord: React.FC<WordRenderArgs> = ({ word, frame, fps, wordStartFrame, style, fontStack, uppercase }) => {
  const t = frame - wordStartFrame;
  const chars = Array.from(word);
  // one letter every ~40ms; RTL shows whole words (partial Arabic breaks shaping)
  const shown = t < 0 ? 0 : isRTL(word) ? chars.length : Math.min(chars.length, Math.floor(t / Math.max(1, 0.04 * fps)) + 1);
  const fill: React.CSSProperties = { backgroundImage: ARCADE_FILL, WebkitBackgroundClip: "text", backgroundClip: "text", WebkitTextFillColor: "transparent", color: "transparent" };
  return (
    // the untyped letters keep their space so the line never shifts
    <span style={{ fontFamily: fontStack, fontSize: style.fontSize, fontWeight: 400, textTransform: uppercase ? "uppercase" : "none", lineHeight: 1.4, display: "inline-block", filter: "drop-shadow(3px 3px 0 #2A0A00)" }}>
      <span style={fill}>{chars.slice(0, shown).join("")}</span>
      <span style={{ visibility: "hidden" }}>{chars.slice(shown).join("")}</span>
    </span>
  );
};

// --- Submagic-inspired styles ------------------------------------------------

// Soft reveal: each word fades (and optionally un-blurs) in as it's said.
// Used by Soft Serif (blur + glow), Vintage (plain quick fade) and Luxe (lowercase italic).
function softRevealWord(opts: { blurPx: number; seconds: number; shadow: string; css?: React.CSSProperties }) {
  const Word: React.FC<WordRenderArgs> = ({ word, frame, fps, wordStartFrame, style, fontStack, uppercase }) => {
    const t = frame - wordStartFrame;
    const e = interpolate(t, [0, Math.max(1, Math.round(opts.seconds * fps))], [0, 1], { extrapolateLeft: "clamp", extrapolateRight: "clamp", easing: Easing.out(Easing.cubic) });
    const blur = (1 - e) * opts.blurPx;
    return <span style={{ fontFamily: fontStack, fontSize: style.fontSize, fontWeight: style.fontWeight ?? 400, textTransform: uppercase ? "uppercase" : "none", display: "inline-block", opacity: e, filter: blur > 0.1 ? `blur(${blur.toFixed(1)}px)` : "none", color: style.fontColor, textShadow: opts.shadow, ...opts.css }}>{word}</span>;
  };
  return Word;
}
const SoftSerifWord = softRevealWord({ blurPx: 8, seconds: 0.35, shadow: "0 0 10px rgba(255,255,255,0.55), 0 0 26px rgba(255,255,255,0.3)" });
const VintageWord = softRevealWord({ blurPx: 0, seconds: 0.15, shadow: "0 2px 10px rgba(0,0,0,0.55)" });
const LuxeWord = softRevealWord({ blurPx: 10, seconds: 0.35, shadow: "0 2px 14px rgba(0,0,0,0.45)", css: { fontWeight: 400, fontStyle: "italic", textTransform: "lowercase" } });

// Accent font: a plain line where the block's key word switches to a second
// font in the highlight colour (Bebas Accent: Bebas caps; Italic Accent: italic serif).
function accentFontWord(opts: { stack: string; scale: number; italic?: boolean; upper?: boolean; weight?: number }) {
  const Word: React.FC<WordRenderArgs> = ({ word, isEmphasis, isActive, style, fontStack }) => {
    const shadow = "0 2px 10px rgba(0,0,0,0.5)";
    if (isEmphasis) {
      return <span style={{ fontFamily: opts.stack, fontSize: Math.round(style.fontSize * opts.scale), fontWeight: opts.weight ?? 400, fontStyle: opts.italic ? "italic" : "normal", textTransform: opts.upper ? "uppercase" : "none", lineHeight: 1, padding: opts.italic ? "0 0.06em" : 0, display: "inline-block", color: style.highlightColor, textShadow: shadow }}>{word}</span>;
    }
    return <span style={{ fontFamily: fontStack, fontSize: style.fontSize, fontWeight: style.fontWeight ?? 600, display: "inline-block", color: style.fontColor, opacity: isActive ? 1 : 0.92, textShadow: shadow }}>{word}</span>;
  };
  return Word;
}
const BebasAccentWord = accentFontWord({ stack: "'Bebas Neue', Impact, sans-serif", scale: 1.45, upper: true });
const ItalicAccentWord = accentFontWord({ stack: "'Instrument Serif', Georgia, serif", scale: 1.05, italic: true });

// Box styles: the caption sits on a solid box (containerStyle) and the spoken
// word is shown by "color" (text colour), "marker" (highlighter behind it) or
// "chip" (its own coloured box). `reveal` hides words until they're said.
function boxWord(mode: "color" | "marker" | "chip", reveal = false) {
  const Word: React.FC<WordRenderArgs> = ({ word, isActive, frame, wordStartFrame, style, fontStack, uppercase }) => {
    const shown = !reveal || frame >= wordStartFrame;
    const base: React.CSSProperties = { fontFamily: fontStack, fontSize: style.fontSize, fontWeight: style.fontWeight ?? 800, textTransform: uppercase ? "uppercase" : "none", display: "inline-block", opacity: shown ? 1 : 0, color: style.fontColor, borderRadius: "0.12em" };
    // the marker / chip needs a little room around the word; plain colour doesn't
    if (mode !== "color") { base.padding = "0 0.1em"; base.margin = "0 -0.1em"; }
    if (isActive && mode === "color") base.color = style.highlightColor;
    if (isActive && mode === "marker") base.backgroundColor = style.highlightColor;
    if (isActive && mode === "chip") { base.backgroundColor = style.highlightColor; base.color = style.bgColor || "#000000"; }
    return <span style={base}>{word}</span>;
  };
  return Word;
}
const CreamBoxWord = boxWord("color", true);
const ColorBoxWord = boxWord("color");
const PaperWord = boxWord("marker");
const LabelBoxWord = boxWord("chip");
/** Solid box behind the whole caption, coloured by style.bgColor. */
function solidBox(radius: string, pad = "0.18em 0.4em") {
  return (style: SubtitleStyle): React.CSSProperties => ({ backgroundColor: style.bgColor, borderRadius: radius, padding: pad, boxShadow: "0 4px 14px rgba(0,0,0,0.25)" });
}

// --- registry ---------------------------------------------------------------

/** An effects style. `defaultStyle` only lists what differs from these shared defaults. */
function effect(template: Omit<CaptionTemplate, "category">): CaptionTemplate {
  return {
    ...template,
    category: "effects",
    // Picking a style copies defaultStyle over the current one, so every field
    // another style may have changed must be present here.
    defaultStyle: {
      template: template.id,
      animation: "none",
      wordAnimation: "none",
      borderColor: "#000000",
      borderWidth: 0,
      bgColor: "#000000",
      bgOpacity: 0,
      ...template.defaultStyle,
    },
  };
}

export const CAPTION_TEMPLATES: CaptionTemplate[] = [
  classicTemplate("classic-pop", "Pop", "pop"),
  classicTemplate("classic-karaoke", "Karaoke", "karaoke"),
  classicTemplate("classic-highlight", "Highlight", "word-highlight"),
  classicTemplate("classic-bar", "Bar", "word-highlight", {
    fontSize: 48,
    highlightColor: "#FFFFFF",
    borderWidth: 0,
    bgOpacity: 0.65,
  }),
  effect({
    id: "hormozi",
    label: "Hormozi",
    uppercase: true,
    grouping: { maxWords: 4, maxChars: 22 },
    defaultStyle: { captionAnimation: "pop-in", emojiAnimation: "bounce-in", fontFamily: "Montserrat", fontSize: 74, fontColor: "#FFFFFF", highlightColor: "#FFE000", borderWidth: 7, letterSpacing: 0.05 },
    activeScale: 1.2,
    settledScale: 1.16,
    renderWord: (args) => <HormoziWord {...args} />,
    ownOutline: true,
  }),
  effect({
    id: "tiktok-bounce",
    ownWordMotion: true,
    label: "TikTok Bounce",
    grouping: { maxWords: 4, maxChars: 24 },
    defaultStyle: { captionAnimation: "scale-bounce", emojiAnimation: "bounce-in-wiggle", fontFamily: "Inter", fontSize: 64, fontColor: "#FFFFFF", highlightColor: "#3DD68C", borderWidth: 4 },
    activeScale: 1.1,
    settledScale: 1,
    renderWord: (args) => <TikTokBounceWord {...args} />,
    ownOutline: true,
  }),
  effect({
    id: "typewriter",
    ownWordMotion: true,
    label: "Typewriter",
    grouping: { maxWords: 5, maxChars: 28 },
    defaultStyle: { captionAnimation: "typewriter", emojiAnimation: "pop-in", fontFamily: "Inter", fontSize: 58, fontColor: "#FFFFFF", highlightColor: "#FFE000" },
    extras: [{ key: "typeSpeed", label: "Type speed", min: 0.5, max: 3, step: 0.1, default: 1 }],
    renderWord: (args) => <TypewriterWord {...args} />,
  }),
  effect({
    id: "mrbeast",
    label: "MrBeast",
    uppercase: true,
    grouping: { maxWords: 3, maxChars: 14 },
    defaultStyle: { captionAnimation: "scale-bounce", emojiAnimation: "bounce-in", fontFamily: "Luckiest Guy", fontSize: 88, wordSpacing: 1.6, fontColor: "#FFFFFF", highlightColor: "#FFE000", borderWidth: 8 },
    activeScale: 1.32,
    settledScale: 1.22,
    renderWord: (args) => <MrBeastWord {...args} />,
    ownOutline: true,
  }),
  effect({
    id: "dynamic-minimal",
    label: "Minimal",
    grouping: { maxWords: 5, maxChars: 30 },
    defaultStyle: { captionAnimation: "fade-in", emojiAnimation: "scale", fontFamily: "Inter", fontSize: 60, fontColor: "#FFFFFF", highlightColor: "#FFFFFF" },
    activeScale: 1.07,
    renderWord: (args) => <MinimalWord {...args} />,
  }),
  {
    id: "subtitle",
    ownWordMotion: true,
    label: "Subtitle",
    category: "classic",
    // A translated subtitle (2 lines x 42 chars) stays one block.
    grouping: { maxWords: 24, maxChars: 90, maxDurationMs: 7000 },
    // main.py SUBTITLE_STYLE must match this.
    defaultStyle: { template: "subtitle", animation: "none", captionAnimation: "none", wordAnimation: "none", fontFamily: "Inter", fontSize: 46, fontWeight: 600, fontColor: "#FFFFFF", highlightColor: "#FFFFFF", borderColor: "#000000", borderWidth: 2, bgColor: "#000000", bgOpacity: 0, punctuation: true },
    renderWord: (args) => <SubtitleWord {...args} />,
  },
  effect({
    id: "podcast",
    ownWordMotion: true,
    label: "Podcast",
    grouping: { maxWords: 5, maxChars: 28 },
    defaultStyle: { captionAnimation: "slide-up", emojiAnimation: "pop-in", fontFamily: "Inter", fontSize: 96, fontColor: "#FFFFFF", highlightColor: "#FFFFFF" },
    selfStacks: true,
    renderWord: (args) => <PodcastWord {...args} />,
  }),
  {
    id: "doac",
    label: "Podcast (DOAC)",
    category: "effects",
    // Phrase-sized blocks (a run-up, a punch, a tail), like the Imran edit.
    grouping: { maxWords: 7, maxChars: 44, maxDurationMs: 2800 },
    // Must match main.DOAC_STYLE exactly (the trailer writes it verbatim).
    defaultStyle: { template: "doac", animation: "none", fontFamily: "Montserrat", fontSize: 150, fontColor: "#FFFFFF", highlightColor: "#FFFFFF", borderColor: "#000000", borderWidth: 0, bgColor: "#000000", bgOpacity: 0, fontWeight: 800 },
    // Tight word spacing: the three sizes set their own rhythm.
    containerStyle: (style) => ({ gap: `${Math.round(style.fontSize * 0.03)}px ${Math.round(style.fontSize * 0.1 * (style.wordSpacing ?? 1))}px` }),
    assignRoles: doacRoles,
    assignAccents: doacAccents,
    sideAligns: true,
    renderWord: (args) => <DoACWord {...args} />,
  },
  effect({
    id: "extrude-3d",
    label: "3D Extrude",
    uppercase: true,
    grouping: { maxWords: 3, maxChars: 18 },
    defaultStyle: { captionAnimation: "pop-in", emojiAnimation: "pop-in", fontFamily: "Anton", fontSize: 84, fontColor: "#FFFFFF", highlightColor: "#FFE45C", borderColor: "#141414", borderWidth: 2 },
    activeScale: 1.09,
    spreadPx: 8,
    renderWord: (args) => <Extrude3DWord {...args} />,
    ownOutline: true,
  }),
  effect({
    id: "whip-blur",
    ownWordMotion: true,
    label: "Whip Blur",
    grouping: { maxWords: 4, maxChars: 22 },
    defaultStyle: { captionAnimation: "slide-up", emojiAnimation: "slide-up", fontFamily: "Outfit", fontSize: 66, fontColor: "#FFFFFF", highlightColor: "#FF4D6D", borderColor: "#111111", borderWidth: 2 },
    renderWord: (args) => <WhipBlurWord {...args} />,
    ownOutline: true,
  }),
  effect({
    id: "zoom-rush",
    ownWordMotion: true,
    label: "Zoom Rush",
    uppercase: true,
    grouping: { maxWords: 3, maxChars: 18 },
    defaultStyle: { captionAnimation: "zoom-in", emojiAnimation: "pop-in", fontFamily: "Anton", fontSize: 84, fontColor: "#FFFFFF", highlightColor: "#00E0FF", borderColor: "#0A0A0A", borderWidth: 2 },
    activeScale: ZOOM_RUSH_FROM * 1.06,
    growthCurve: (t, fps) => interpolate(zoomRushEase(t, fps), [0, 1], [ZOOM_RUSH_FROM, 1]) * 1.06 - 1,
    renderWord: (args) => <ZoomRushWord {...args} />,
    ownOutline: true,
  }),
  effect({
    id: "squash-pop",
    label: "Squash Pop",
    grouping: { maxWords: 3, maxChars: 20 },
    defaultStyle: { captionAnimation: "scale-bounce", emojiAnimation: "bounce-in", fontFamily: "Gabarito", fontSize: 70, fontColor: "#FFFFFF", highlightColor: "#FFD23F", borderColor: "#1B1B1B", borderWidth: 3 },
    activeScale: 1.18,
    settledScale: 1,
    renderWord: (args) => <SquashPopWord {...args} />,
    ownOutline: true,
  }),
  effect({
    id: "chrome-shine",
    label: "Chrome",
    uppercase: true,
    grouping: { maxWords: 3, maxChars: 18 },
    defaultStyle: { captionAnimation: "fade-in", emojiAnimation: "scale", fontFamily: "Anton", fontSize: 84, fontColor: "#FFFFFF", highlightColor: "#FFFFFF", borderColor: "#111111", borderWidth: 2 },
    activeScale: 1.08,
    // only the 8% entrance overshoot; back to normal size after ~9 frames
    growthCurve: (t, fps) => 0.08 * (1 - spring({ frame: t, fps, config: { mass: 0.5, stiffness: 200, damping: 12 }, durationInFrames: 9 })),
    spreadPx: 1,
    renderWord: (args) => <ChromeShineWord {...args} />,
    ownOutline: true,
  }),
  effect({
    id: "apple",
    ownWordMotion: true,
    label: "Apple",
    grouping: { maxWords: 4, maxChars: 26 },
    defaultStyle: { captionAnimation: "slide-up", emojiAnimation: "fade-in", fontFamily: "Inter", fontSize: 62, fontColor: "#FFFFFF", highlightColor: "#FFFFFF" },
    renderWord: (args) => <AppleWord {...args} />,
    ownOutline: true,
  }),
  effect({
    id: "glitch-rgb",
    label: "Glitch RGB",
    uppercase: true,
    grouping: { maxWords: 3, maxChars: 22 },
    defaultStyle: { captionAnimation: "blink-fade", emojiAnimation: "pop-in", fontFamily: "Space Grotesk", fontSize: 70, fontColor: "#FFFFFF", highlightColor: "#00E5FF" },
    renderWord: (args) => <GlitchWord {...args} />,
    ownOutline: true,
  }),
  effect({
    id: "matrix-decode",
    ownWordMotion: true,
    label: "Matrix",
    grouping: { maxWords: 3, maxChars: 20 },
    defaultStyle: { captionAnimation: "fade-in", emojiAnimation: "scale", fontFamily: "Space Grotesk", fontSize: 66, fontColor: "#00FF41", highlightColor: "#00FF41" },
    extras: [{ key: "decodeSpeed", label: "Decode speed", min: 0.5, max: 2, step: 0.1, default: 1 }],
    renderWord: (args) => <MatrixWord {...args} />,
  }),
  effect({
    id: "particle-burst",
    label: "Particle Burst",
    uppercase: true,
    grouping: { maxWords: 3, maxChars: 20 },
    defaultStyle: { captionAnimation: "pop-in", emojiAnimation: "bounce-in", fontFamily: "Outfit", fontSize: 70, fontColor: "#FFFFFF", highlightColor: "#FFD700" },
    activeScale: 1.14,
    renderWord: (args) => <ParticleWord {...args} />,
    ownOutline: true,
  }),
  effect({
    id: "highlight",
    label: "Marker",
    uppercase: true,
    grouping: { maxWords: 4, maxChars: 22 },
    defaultStyle: { captionAnimation: "fade-in", emojiAnimation: "pop-in", fontFamily: "Montserrat", fontSize: 62, fontColor: "#FFFFFF", highlightColor: "#FFE94E" },
    renderWord: (args) => <HighlightWord {...args} />,
  }),
  effect({
    id: "gradient-fill",
    label: "Gradient",
    grouping: { maxWords: 3, maxChars: 20 },
    defaultStyle: { captionAnimation: "fade-in", emojiAnimation: "scale", fontFamily: "Montserrat", fontSize: 72, fontColor: "#FFFFFF", highlightColor: "#FF2063" },
    activeScale: 1.09,
    renderWord: (args) => <GradientFillWord {...args} />,
  }),
  effect({
    id: "neon-glow",
    label: "Neon Glow",
    uppercase: true,
    grouping: { maxWords: 3, maxChars: 20 },
    defaultStyle: { captionAnimation: "blink-fade", emojiAnimation: "pop-in", fontFamily: "Outfit", fontSize: 66, fontColor: "#00FFF0", highlightColor: "#00FFF0" },
    renderWord: (args) => <NeonGlowWord {...args} />,
  }),
  effect({
    id: "neon-accent",
    label: "Neon Accent",
    uppercase: true,
    grouping: { maxWords: 4, maxChars: 22 },
    defaultStyle: { captionAnimation: "fade-in", emojiAnimation: "pop-in", fontFamily: "Montserrat", fontSize: 64, fontColor: "#FFFFFF", highlightColor: "#53FF01" },
    activeScale: 1.11,
    renderWord: (args) => <NeonAccentWord {...args} />,
  }),
  effect({
    id: "editorial-emphasis",
    label: "Editorial",
    grouping: { maxWords: 4, maxChars: 26 },
    defaultStyle: { captionAnimation: "fade-in", emojiAnimation: "fade-in", fontFamily: "Inter", fontSize: 64, fontColor: "#F5F0D0", highlightColor: "#FFFFFF" },
    activeScale: 1.32,
    // starts 12% big, pinned on its left edge, and springs down to normal
    growthCurve: (t, fps) => 0.12 * (1 - entrySpring(t, fps)),
    growFrom: "left",
    renderWord: (args) => <EditorialWord {...args} />,
  }),
  effect({
    id: "emoji-pop",
    label: "Emoji Pop",
    uppercase: true,
    grouping: { maxWords: 3, maxChars: 20 },
    defaultStyle: { captionAnimation: "pop-in", emojiAnimation: "bounce-in-wiggle", fontFamily: "Gabarito", fontSize: 64, fontColor: "#FFFFFF", highlightColor: "#FF76FF" },
    activeScale: 1.16,
    spreadPx: 2,
    renderWord: (args) => <EmojiPopWord {...args} />,
  }),
  effect({
    id: "kinetic-slam",
    ownWordMotion: true,
    label: "Kinetic Slam",
    uppercase: true,
    grouping: { maxWords: 3, maxChars: 18 },
    defaultStyle: { captionAnimation: "slide-up-in", emojiAnimation: "bounce-in", fontFamily: "Anton", fontSize: 80, fontColor: "#FFFFFF", highlightColor: "#FFD700" },
    renderWord: (args) => <KineticSlamWord {...args} />,
  }),
  effect({
    id: "clip-wipe",
    ownWordMotion: true,
    label: "Clip Wipe",
    uppercase: true,
    grouping: { maxWords: 3, maxChars: 20 },
    defaultStyle: { captionAnimation: "border-reveal", emojiAnimation: "pop-in", fontFamily: "Poppins", fontSize: 66, fontColor: "#FFFFFF", highlightColor: "#FFD700" },
    renderWord: (args) => <ClipWipeWord {...args} />,
  }),
  effect({
    id: "blend-difference",
    label: "Blend",
    uppercase: true,
    grouping: { maxWords: 3, maxChars: 20 },
    defaultStyle: { captionAnimation: "fade-in", emojiAnimation: "scale", fontFamily: "Montserrat", fontSize: 72, fontColor: "#FFFFFF", highlightColor: "#FFFFFF" },
    activeScale: 1.09,
    renderWord: (args) => <BlendDifferenceWord {...args} />,
  }),
  effect({
    id: "texture",
    label: "Texture",
    uppercase: true,
    grouping: { maxWords: 3, maxChars: 18 },
    defaultStyle: { captionAnimation: "fade-in", emojiAnimation: "scale", fontFamily: "Anton", fontSize: 78, fontColor: "#FFD0A0", highlightColor: "#FFAA44" },
    renderWord: (args) => <TextureWord {...args} />,
  }),
  effect({
    id: "pill-karaoke",
    label: "Pill",
    grouping: { maxWords: 4, maxChars: 24 },
    defaultStyle: { captionAnimation: "fade-in", emojiAnimation: "pop-in", fontFamily: "Poppins", fontSize: 58, fontColor: "#A6A6A6", highlightColor: "#1C1E1D", bgColor: "#E7E5E7" },
    containerStyle: (style) => ({ backgroundColor: style.bgColor, borderRadius: 22, padding: "10px 32px", boxShadow: "0 2px 8px rgba(0,0,0,0.12)" }),
    renderWord: (args) => <PillKaraokeWord {...args} />,
  }),
  effect({
    id: "devin",
    label: "Devin Jatho",
    uppercase: true,
    grouping: { maxWords: 3, maxChars: 20 },
    defaultStyle: { captionAnimation: "fade-in", emojiAnimation: "scale", fontFamily: "Montserrat", fontSize: 72, fontColor: "#FFFFFF", highlightColor: "#BFF4FF", fontWeight: 800 },
    activeScale: 1.08,
    settledScale: 1.06,
    renderWord: (args) => <DevinWord {...args} />,
  }),
  effect({
    id: "iman",
    label: "Iman Gadzhi",
    grouping: { maxWords: 4, maxChars: 24 },
    // all white, lowercase: the spoken word goes from light to bold (no color)
    defaultStyle: { captionAnimation: "fade-in", emojiAnimation: "fade-in", fontFamily: "Montserrat", fontSize: 64, fontColor: "#FFFFFF", highlightColor: "#FFFFFF" },
    activeScale: 1.06,
    renderWord: (args) => <WeightShiftWord {...args} />,
  }),
  effect({
    id: "one-word",
    ownWordMotion: true,
    label: "One Word",
    uppercase: true,
    grouping: { maxWords: 1, maxChars: 14 },
    defaultStyle: { maxWords: 1, captionAnimation: "none", emojiAnimation: "pop-in", fontFamily: "Montserrat", fontSize: 112, fontColor: "#FFFFFF", highlightColor: "#FFE000", borderWidth: 6 },
    renderWord: (args) => <OneWordWord {...args} />,
    ownOutline: true,
  }),
  effect({
    id: "serif-mix",
    ownWordMotion: true,
    label: "Serif Mix",
    grouping: { maxWords: 5, maxChars: 28 },
    defaultStyle: { captionAnimation: "fade-in", emojiAnimation: "fade-in", fontFamily: "Inter", fontSize: 60, fontColor: "#FFFFFF", highlightColor: "#FFFFFF" },
    renderWord: (args) => <SerifMixWord {...args} />,
  }),
  effect({
    id: "outline-fill",
    label: "Outline Fill",
    uppercase: true,
    grouping: { maxWords: 3, maxChars: 18 },
    defaultStyle: { captionAnimation: "fade-in", emojiAnimation: "pop-in", fontFamily: "Anton", fontSize: 84, fontColor: "#FFFFFF", highlightColor: "#FFE14D" },
    activeScale: 1.08,
    settledScale: 1.06,
    spreadPx: 3,
    renderWord: (args) => <OutlineFillWord {...args} />,
    ownOutline: true,
    fixedOutline: true,
  }),
  effect({
    id: "aura",
    label: "Aura",
    grouping: { maxWords: 5, maxChars: 24 },
    defaultStyle: { captionAnimation: "fade-in", emojiAnimation: "fade-in", fontFamily: "Gabarito", fontSize: 60, fontColor: "#FFFFFF", highlightColor: "#FFFFFF" },
    spreadPx: 2,
    renderWord: (args) => <AuraWord {...args} />,
  }),
  effect({
    id: "luxe",
    ownWordMotion: true,
    label: "Luxe",
    grouping: { maxWords: 5, maxChars: 26 },
    defaultStyle: { captionAnimation: "none", emojiAnimation: "fade-in", fontFamily: "Instrument Serif", fontSize: 80, fontColor: "#FFFFFF", highlightColor: "#FFFFFF" },
    renderWord: (args) => <LuxeWord {...args} />,
  }),
  effect({
    id: "champagne",
    label: "Champagne",
    grouping: { maxWords: 5, maxChars: 28 },
    defaultStyle: { captionAnimation: "fade-in", emojiAnimation: "fade-in", fontFamily: "Playfair Display", fontSize: 62, fontColor: "#FFF4DC", highlightColor: "#E9C46A" },
    renderWord: (args) => <ChampagneWord {...args} />,
  }),
  effect({
    id: "arcade",
    ownWordMotion: true,
    label: "Arcade",
    uppercase: true,
    grouping: { maxWords: 4, maxChars: 20 },
    defaultStyle: { captionAnimation: "none", emojiAnimation: "pop-in", fontFamily: "Press Start 2P", fontSize: 40, fontColor: "#FFD23F", highlightColor: "#FFD23F" },
    renderWord: (args) => <ArcadeWord {...args} />,
  }),
  effect({
    id: "yellow-pop",
    ownWordMotion: true,
    label: "Yellow Pop",
    grouping: { maxWords: 1, maxChars: 14 },
    defaultStyle: { captionAnimation: "none", emojiAnimation: "pop-in", fontFamily: "Fredoka", fontWeight: 700, fontSize: 104, fontColor: "#FFFB00", highlightColor: "#FFFB00", borderWidth: 6, maxWords: 1 },
    renderWord: (args) => <OneWordWord {...args} />,
    ownOutline: true,
  }),
  effect({
    id: "bebas-accent",
    label: "Bebas Accent",
    grouping: { maxWords: 4, maxChars: 24 },
    defaultStyle: { captionAnimation: "fade-in", emojiAnimation: "fade-in", fontFamily: "Inter", fontWeight: 600, fontSize: 54, fontColor: "#FFFFFF", highlightColor: "#F7B500" },
    renderWord: (args) => <BebasAccentWord {...args} />,
  }),
  effect({
    id: "soft-serif",
    ownWordMotion: true,
    label: "Soft Serif",
    grouping: { maxWords: 3, maxChars: 20 },
    defaultStyle: { captionAnimation: "none", emojiAnimation: "fade-in", fontFamily: "Playfair Display", fontWeight: 400, fontSize: 76, fontColor: "#FFFFFF", highlightColor: "#FFFFFF" },
    renderWord: (args) => <SoftSerifWord {...args} />,
  }),
  effect({
    id: "italic-accent",
    label: "Italic Accent",
    grouping: { maxWords: 3, maxChars: 22 },
    defaultStyle: { captionAnimation: "fade-in", emojiAnimation: "fade-in", fontFamily: "Instrument Serif", fontWeight: 400, fontSize: 80, fontColor: "#FFFFFF", highlightColor: "#FFFFFF" },
    renderWord: (args) => <ItalicAccentWord {...args} />,
  }),
  effect({
    id: "vintage",
    ownWordMotion: true,
    label: "Vintage",
    grouping: { maxWords: 5, maxChars: 28 },
    defaultStyle: { captionAnimation: "none", emojiAnimation: "fade-in", fontFamily: "IM Fell English", fontWeight: 400, fontSize: 70, fontColor: "#FFFFFF", highlightColor: "#FFFFFF" },
    renderWord: (args) => <VintageWord {...args} />,
  }),
  effect({
    id: "handwritten",
    label: "Handwritten",
    grouping: { maxWords: 2, maxChars: 16 },
    activeScale: 1.07,
    defaultStyle: { captionAnimation: "fade-in", emojiAnimation: "pop-in", fontFamily: "Shantell Sans", fontSize: 66, fontColor: "#FFFFFF", highlightColor: "#FFE14D" },
    renderWord: (args) => <MinimalWord {...args} />,
  }),
  effect({
    id: "red-line",
    label: "Red Line",
    grouping: { maxWords: 3, maxChars: 20 },
    activeScale: 1.2,
    settledScale: 1.16,
    defaultStyle: { captionAnimation: "pop-in", emojiAnimation: "pop-in", fontFamily: "Inter", fontWeight: 800, fontSize: 66, fontColor: "#FFFFFF", highlightColor: "#FF2A2A", borderWidth: 5 },
    renderWord: (args) => <HormoziWord {...args} />,
    ownOutline: true,
  }),
  effect({
    id: "hormozi-anton",
    label: "Hormozi Anton",
    uppercase: true,
    grouping: { maxWords: 2, maxChars: 16 },
    activeScale: 1.2,
    settledScale: 1.16,
    defaultStyle: { captionAnimation: "slide-up", emojiAnimation: "bounce-in", fontFamily: "Anton", fontWeight: 400, fontSize: 96, fontColor: "#FFC00B", highlightColor: "#FFFFFF", borderWidth: 4 },
    renderWord: (args) => <HormoziWord {...args} />,
    ownOutline: true,
  }),
  effect({
    id: "cream-box",
    ownWordMotion: true,
    label: "Cream Box",
    grouping: { maxWords: 4, maxChars: 22 },
    containerStyle: solidBox("0.12em"),
    defaultStyle: { captionAnimation: "none", emojiAnimation: "pop-in", fontFamily: "Inter", fontWeight: 800, fontSize: 60, fontColor: "#111111", highlightColor: "#F64F46", bgColor: "#FFF5E3" },
    renderWord: (args) => <CreamBoxWord {...args} />,
  }),
  effect({
    id: "yellow-box",
    label: "Yellow Box",
    uppercase: true,
    grouping: { maxWords: 3, maxChars: 20 },
    containerStyle: solidBox("0.08em"),
    defaultStyle: { captionAnimation: "pop-in", emojiAnimation: "pop-in", fontFamily: "Anton", fontWeight: 400, fontSize: 70, fontColor: "#1C1E1D", highlightColor: "#1C1E1D", bgColor: "#FFE600" },
    renderWord: (args) => <ColorBoxWord {...args} />,
  }),
  effect({
    id: "paper",
    label: "Paper",
    grouping: { maxWords: 3, maxChars: 22 },
    containerStyle: solidBox("0.08em"),
    defaultStyle: { captionAnimation: "fade-in", emojiAnimation: "fade-in", fontFamily: "Playfair Display", fontWeight: 500, fontSize: 58, fontColor: "#1C1E1D", highlightColor: "#FFE600", bgColor: "#FFFFFF" },
    renderWord: (args) => <PaperWord {...args} />,
  }),
  effect({
    id: "white-card",
    label: "White Card",
    grouping: { maxWords: 3, maxChars: 20 },
    containerStyle: solidBox("0.35em", "0.25em 0.6em"),
    defaultStyle: { captionAnimation: "fade-in", emojiAnimation: "pop-in", fontFamily: "Poppins", fontWeight: 700, fontSize: 54, fontColor: "#000000", highlightColor: "#3B5BFF", bgColor: "#FFFFFF" },
    renderWord: (args) => <ColorBoxWord {...args} />,
  }),
  effect({
    id: "label-box",
    label: "Label Box",
    grouping: { maxWords: 4, maxChars: 24 },
    containerStyle: solidBox("0.1em"),
    defaultStyle: { captionAnimation: "pop-in", emojiAnimation: "pop-in", fontFamily: "Montserrat", fontWeight: 800, fontSize: 56, fontColor: "#FFFFFF", highlightColor: "#22E33A" },
    renderWord: (args) => <LabelBoxWord {...args} />,
  }),
  {
    ...classicTemplate("orange-box", "Orange Box", "karaoke", { fontFamily: "Montserrat", fontWeight: 900, fontSize: 62, highlightColor: "#FF5700", bgColor: "#FFFFFF", borderWidth: 3 }),
    category: "effects",
    uppercase: true,
  },
  ...LIBRARY_TEMPLATES.map((t) => effect({ ...t, renderWord: () => null })),
];

const ANIMATION_TO_TEMPLATE: Record<SubtitleAnimation, string> = {
  pop: "classic-pop",
  karaoke: "classic-karaoke",
  "word-highlight": "classic-highlight",
  none: "dynamic-minimal",
};

/**
 * Styles taken out of the picker (2026-12-19), and the closest style left.
 * Saved projects that still name one of them render with its replacement.
 */
const REMOVED_TEMPLATES: Record<string, string> = {
  "classic-clean": "dynamic-minimal",
  "glossy-gradient": "devin",
  "weight-shift": "iman",
  "parallax-layers": "serif-mix",
  "flip-3d": "kinetic-slam",
};

/** Resolve the template id for a style, falling back via its legacy `animation`. */
export function resolveTemplateId(style: SubtitleStyle): string {
  if (style.template) return REMOVED_TEMPLATES[style.template] ?? style.template;
  return ANIMATION_TO_TEMPLATE[style.animation] ?? "classic-pop";
}

export function getCaptionTemplate(id: string): CaptionTemplate {
  const want = REMOVED_TEMPLATES[id] ?? id;
  return CAPTION_TEMPLATES.find((t) => t.id === want) ?? CAPTION_TEMPLATES[0];
}

/** Outline and background for the element around a caption's words. */
export function captionBlockStyle(template: CaptionTemplate, style: SubtitleStyle): React.CSSProperties {
  return { ...captionOutlineStyle(template, style), ...(template.containerStyle ?? boxStyle)(style) };
}

/**
 * Outline for styles that don't draw one themselves: a real text stroke set on
 * the caption block (it inherits down to every word). paint-order keeps the
 * stroke behind the letters, so the width is doubled to show the full amount.
 * ponytail: styles with a transparent text fill (gradient, chrome) show the
 * stroke as the letter edge, which reads fine but isn't the same as a halo.
 */
function captionOutlineStyle(template: CaptionTemplate, style: SubtitleStyle): React.CSSProperties {
  const w = style.borderWidth ?? 0;
  if (template.ownOutline || w <= 0) return {};
  return {
    WebkitTextStroke: `${w * 2}px ${style.borderColor || "#000000"}`,
    paintOrder: "stroke fill",
  };
}
