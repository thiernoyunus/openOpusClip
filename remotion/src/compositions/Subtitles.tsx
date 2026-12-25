import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  AbsoluteFill,
  Sequence,
  useCurrentFrame,
  useVideoConfig,
  interpolate,
  Easing,
  delayRender,
  continueRender,
} from "remotion";
import type { SubtitleConfig, SubtitleStyle } from "../lib/types";
import { groupCaptionsIntoBlocks, getActiveWordIndex } from "../lib/captions";
import { dominantDir } from "../lib/rtl";
import { getFontStack, captionFontFaces, BUNDLED_CAPTION_FONTS } from "../lib/fonts";
import { getCaptionTemplate, resolveTemplateId, captionWordSpacing, wordGrowth, useWordPush, captionOutlineStyle } from "../lib/captionTemplates";
import { Lottie, type LottieAnimationData } from "@remotion/lottie";
import { animatedSlug, lottieUrl } from "../lib/animatedEmoji.ts";
import { useNearPlayhead } from "../lib/nearPlayhead";

interface SubtitlesProps {
  config: SubtitleConfig;
}

const POSITION_MAP: Record<string, React.CSSProperties> = {
  top: { top: "12%", bottom: "auto" },
  middle: { top: "45%", bottom: "auto" },
  bottom: { bottom: "10%", top: "auto" },
};

// Drop-shadow size presets (offsetY/blur in px). Applied as a CSS `filter` on the
// whole caption block, so it layers over every template uniformly without touching
// any per-word renderer. `none`/undefined → no filter.
const SHADOW_MAP: Record<string, { oy: number; blur: number }> = {
  small: { oy: 2, blur: 4 },
  medium: { oy: 4, blur: 10 },
  large: { oy: 8, blur: 20 },
};

/**
 * Combined CSS `filter` for the caption block: an optional drop-shadow preset
 * plus an optional glow halo. Both layer over every template uniformly without
 * touching any per-word renderer. Returns undefined when neither is set.
 */
function blockFilter(style: SubtitleStyle): string | undefined {
  const parts: string[] = [];

  const preset = style.shadow && SHADOW_MAP[style.shadow];
  if (preset) {
    const color = style.shadowColor ?? "#000000";
    parts.push(`drop-shadow(0 ${preset.oy}px ${preset.blur}px ${color})`);
  }

  if (style.glow) {
    const color = style.glowColor ?? "#FFFFFF";
    // Map intensity 0–100 to a font-size-relative blur so the glow reads the
    // same across caption sizes. Two stacked shadows give a denser halo.
    const intensity = style.glowIntensity ?? 30;
    const blur = (intensity / 100) * (style.fontSize ?? 56) * 0.5;
    parts.push(`drop-shadow(0 0 ${blur.toFixed(1)}px ${color})`);
    parts.push(`drop-shadow(0 0 ${(blur / 2).toFixed(1)}px ${color})`);
  }

  return parts.length ? parts.join(" ") : undefined;
}

/**
 * Emoji default to 2.5x the caption text. At 1x they read as punctuation next
 * to the words instead of as a beat of their own.
 */
export const DEFAULT_EMOJI_SIZE = 2.5;

// Above/below emojis are tied to the caption LINE, not a single word: every
// emoji in the on-screen block shows centered above (or below) the line for the
// block's full duration, so the viewer actually has time to register it. The row
// container handles placement; each item handles size + entrance animation.
function emojiRowStyle(
  style: SubtitleStyle,
  placement: "above-word" | "below-word"
): React.CSSProperties {
  // Gap between the emoji row and the caption line, scaled to the caption size.
  const gap = (style.emojiGap ?? 0.2) * style.fontSize;
  const isAbove = placement === "above-word";
  return {
    position: "absolute",
    left: "50%",
    transform: "translateX(-50%)",
    ...(isAbove ? { bottom: "100%", marginBottom: gap } : { top: "100%", marginTop: gap }),
    display: "flex",
    flexDirection: "row",
    alignItems: "flex-end",
    justifyContent: "center",
    gap: `${Math.round(style.fontSize * 0.15)}px`,
    whiteSpace: "nowrap",
    pointerEvents: "none",
    zIndex: 2,
  };
}

function emojiItemStyle(
  style: SubtitleStyle,
  placement: "above-word" | "below-word",
  animation: NonNullable<SubtitleStyle["emojiAnimation"]>,
  frame: number,
  fps: number
): React.CSSProperties {
  const size = style.emojiSize ?? DEFAULT_EMOJI_SIZE;
  // Entrance is anchored to the block start (frame 0 of the block Sequence) so
  // every emoji is up for the whole time the caption line is on screen.
  // Half a second. The old 0.25s was over before the eye caught it, which made
  // every motion preset read as "no animation at all".
  const introFrames = Math.max(1, Math.round(0.5 * fps));
  const p = interpolate(frame, [0, introFrames], [0, 1], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
    easing: Easing.out(Easing.cubic),
  });
  const isAbove = placement === "above-word";
  const normalized = animation === "pop" ? "pop-in" : animation === "bounce" ? "bounce-in" : animation;
  const popScale =
    normalized === "pop-in" || normalized === "scale" || normalized === "bounce-in" || normalized === "bounce-in-wiggle"
      ? 0.45 + p * 0.65
      : 1;
  // Bounce/float away from the caption line: up when above, down when below.
  const dir = isAbove ? -1 : 1;
  const bounceY =
    normalized === "bounce-in" || normalized === "bounce-in-wiggle"
      ? dir * Math.sin(p * Math.PI) * style.fontSize * 0.18
      : 0;
  const floatY = normalized === "float" ? dir * Math.sin(frame / 6) * style.fontSize * 0.06 : 0;
  const slideDistance = style.fontSize * 0.65 * (1 - p);
  const slideX =
    normalized === "slide-right"
      ? -slideDistance
      : normalized === "slide-left"
        ? slideDistance
        : normalized === "slide-bottom-right" || normalized === "slide-diagonal-bottom-right"
          ? -slideDistance
          : normalized === "slide-top-right" || normalized === "slide-diagonal-top-right"
            ? -slideDistance
            : normalized === "slide-diagonal-bottom-left" || normalized === "slide-diagonal-top-left"
              ? slideDistance
              : 0;
  const slideY =
    normalized === "slide-up"
      ? style.fontSize * 0.65 * (1 - p)
      : normalized === "slide-up-down"
        ? // rises from below, overshoots past the rest point, then settles
          style.fontSize * (0.65 * (1 - p) - Math.sin(p * Math.PI) * 0.25)
      : normalized === "slide-down"
        ? -style.fontSize * 0.65 * (1 - p)
        : normalized === "slide-bottom-right" || normalized === "slide-diagonal-bottom-right" || normalized === "slide-diagonal-bottom-left"
          ? -slideDistance
          : normalized === "slide-top-right" || normalized === "slide-diagonal-top-right" || normalized === "slide-diagonal-top-left"
            ? slideDistance
            : 0;
  const wiggle = normalized === "bounce-in-wiggle" ? Math.sin(p * Math.PI * 4) * 10 * (1 - p) : 0;
  const rotate = normalized === "rotate" ? 360 * p : wiggle;

  return {
    display: "inline-block",
    fontSize: Math.round(style.fontSize * 0.82 * size),
    lineHeight: 1,
    opacity: normalized === "none" ? 1 : p,
    transform: `translate(${slideX.toFixed(1)}px, ${(slideY + bounceY + floatY).toFixed(1)}px) rotate(${rotate.toFixed(1)}deg) scale(${popScale.toFixed(3)})`,
    // Scale grows away from the caption line (bottom edge when above, top when below).
    transformOrigin: isAbove ? "center bottom" : "center top",
    WebkitTextStroke: "none",
    textShadow: "none",
    filter: "drop-shadow(0 3px 8px rgba(0,0,0,0.5))",
  };
}

// Google's animated emoji are Lottie files fetched from their font CDN. One
// caption line can repeat the same emoji many times and every caption block
// mounts fresh, so cache the fetch per URL for the life of the render.
const lottieCache = new Map<string, Promise<LottieAnimationData>>();

function loadLottie(url: string): Promise<LottieAnimationData> {
  let pending = lottieCache.get(url);
  if (!pending) {
    pending = fetch(url).then((r) => {
      if (!r.ok) throw new Error(`${url} -> HTTP ${r.status}`);
      return r.json() as Promise<LottieAnimationData>;
    });
    lottieCache.set(url, pending);
  }
  return pending;
}

/**
 * One emoji in the above/below row, drawn as Google's animated artwork.
 * The wrapper keeps the user's motion preset (slide, pop, bounce...) so the
 * emoji still enters the way the plain character would -- the Lottie loop just
 * plays inside it. Falls back to the plain character if the artwork can't load,
 * so a flaky network never leaves a hole in the captions.
 */
const AnimatedEmojiItem: React.FC<{
  char: string;
  slug: string;
  itemStyle: React.CSSProperties;
}> = ({ char, slug, itemStyle }) => {
  const [data, setData] = useState<LottieAnimationData | null>(null);
  const [failed, setFailed] = useState(false);
  const [handle] = useState(() => delayRender("animated-emoji"));
  const url = lottieUrl(slug);

  useEffect(() => {
    let live = true;
    loadLottie(url)
      .then((json) => {
        if (live) setData(json);
      })
      .catch(() => {
        if (live) setFailed(true);
      })
      .finally(() => continueRender(handle));
    return () => {
      live = false;
    };
  }, [url, handle]);

  if (failed || !data) {
    // Before the artwork arrives (and forever, if it never does) the plain
    // character holds the same slot, so the row never jumps.
    return <span style={itemStyle}>{char}</span>;
  }

  // emojiItemStyle sizes the character via fontSize; artwork needs real pixels.
  const px = (itemStyle.fontSize as number) ?? 32;
  return (
    <span style={itemStyle}>
      <Lottie animationData={data} loop style={{ width: px, height: px }} />
    </span>
  );
};

function easeProgress(frame: number, frames: number): number {
  return interpolate(frame, [0, Math.max(1, frames)], [0, 1], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
    easing: Easing.out(Easing.cubic),
  });
}

function captionMotion(
  animation: NonNullable<SubtitleStyle["captionAnimation"]>,
  style: SubtitleStyle,
  frame: number,
  fps: number,
  durationFrames: number,
  rtl: boolean
): { opacity?: number; transformParts: string[]; innerStyle?: React.CSSProperties } {
  const intro = Math.min(durationFrames, Math.max(1, Math.round(0.42 * fps)));
  const p = easeProgress(frame, intro);
  // "-out" presets are EXITS: stay fully visible until the block's tail, then
  // animate out. ep is 0 for most of the block and ramps 0->1 over the last
  // ~0.42s. (Treating them as entrances previously left the caption invisible.)
  const exitFrames = Math.min(durationFrames, Math.max(1, Math.round(0.42 * fps)));
  const ep = easeProgress(frame - (durationFrames - exitFrames), exitFrames);
  const dir = rtl ? -1 : 1; // flip horizontal slides for RTL
  const transformParts: string[] = [];
  let opacity: number | undefined = 1;
  const innerStyle: React.CSSProperties = {};

  switch (animation) {
    case "none":
      return { opacity: 1, transformParts };
    case "show-in":
      opacity = frame <= 1 ? 0 : 1;
      break;
    case "fade":
    case "fade-in":
      opacity = p;
      break;
    case "fade-out":
      opacity = 1 - ep;
      break;
    case "pop-in":
      opacity = p;
      transformParts.push(`scale(${(0.72 + p * 0.28).toFixed(3)})`);
      break;
    case "pop-out":
      opacity = 1 - ep;
      transformParts.push(`scale(${(1 + ep * 0.22).toFixed(3)})`);
      break;
    case "bounce-in":
    case "scale-bounce":
      opacity = p;
      transformParts.push(`scale(${(1 + Math.sin(p * Math.PI) * 0.18).toFixed(3)})`);
      break;
    case "zoom-out":
      opacity = 1 - ep;
      transformParts.push(`scale(${(1 - ep * 0.3).toFixed(3)})`);
      break;
    case "zoom-in":
      opacity = p;
      transformParts.push(`scale(${(0.7 + p * 0.3).toFixed(3)})`);
      break;
    case "slide-up":
    case "slide-up-in":
      opacity = p;
      transformParts.push(`translateY(${((1 - p) * 70).toFixed(1)}px)`);
      break;
    case "slide-up-out":
      opacity = 1 - ep;
      transformParts.push(`translateY(${(-ep * 70).toFixed(1)}px)`);
      break;
    case "slide-up-zoom":
      opacity = p;
      transformParts.push(`translateY(${((1 - p) * 70).toFixed(1)}px)`);
      transformParts.push(`scale(${(1.18 - p * 0.18).toFixed(3)})`);
      break;
    case "slide-up-zoom-out":
      opacity = 1 - ep;
      transformParts.push(`translateY(${(-ep * 70).toFixed(1)}px)`);
      transformParts.push(`scale(${(1 - ep * 0.18).toFixed(3)})`);
      break;
    case "rotate-left":
    case "rotate-slow-left":
      opacity = p;
      transformParts.push(`rotate(${(-(1 - p) * (animation === "rotate-slow-left" ? 8 : 18)).toFixed(1)}deg)`);
      break;
    case "rotate-right":
    case "rotate-slow-right":
      opacity = p;
      transformParts.push(`rotate(${((1 - p) * (animation === "rotate-slow-right" ? 8 : 18)).toFixed(1)}deg)`);
      break;
    case "scale-rotate-right":
      opacity = p;
      transformParts.push(`rotate(${((1 - p) * 20).toFixed(1)}deg)`);
      transformParts.push(`scale(${(0.75 + p * 0.25).toFixed(3)})`);
      break;
    case "rotate-wiggle":
    case "rotate-wiggle-small":
    case "rotate-wiggle-mini":
    case "rotate-wiggle-scale": {
      opacity = p;
      const amount = animation === "rotate-wiggle" ? 9 : animation === "rotate-wiggle-small" ? 5 : 3;
      transformParts.push(`rotate(${(Math.sin(frame / 2.5) * amount * (1 - p * 0.4)).toFixed(1)}deg)`);
      if (animation === "rotate-wiggle-scale") transformParts.push(`scale(${(1 + Math.sin(frame / 3) * 0.04).toFixed(3)})`);
      break;
    }
    case "pop-in-zoom":
      opacity = p;
      transformParts.push(`scale(${(0.6 + Math.sin(p * Math.PI) * 0.18 + p * 0.4).toFixed(3)})`);
      break;
    case "scale-slow-in":
      opacity = p;
      transformParts.push(`scale(${(0.88 + p * 0.12).toFixed(3)})`);
      break;
    case "typewriter":
    case "typewriter-simple":
    case "slide-left-in-typewriter":
      // Block-level no-op: typewriter "types out" the line WORD BY WORD synced to
      // speech (each word appears at its own timestamp) — handled per-word in the
      // render loop (typewriterWordMotion), not by a block-wide clipPath wipe.
      opacity = 1;
      break;
    case "letter-fade-in":
      opacity = p;
      break;
    case "letter-spacing-in":
    case "letter-spacing-bounce-in":
    case "letter-spacing-large-in": {
      opacity = p;
      const start = animation === "letter-spacing-large-in" ? 0.35 : 0.18;
      const bounce = animation === "letter-spacing-bounce-in" ? Math.sin(p * Math.PI) * 0.05 : 0;
      innerStyle.letterSpacing = `${(start * (1 - p) + bounce).toFixed(3)}em`;
      break;
    }
    case "screw-in":
      opacity = p;
      transformParts.push(`rotate(${((1 - p) * -60).toFixed(1)}deg)`);
      transformParts.push(`scale(${(0.55 + p * 0.45).toFixed(3)})`);
      break;
    case "slide-right-bounce":
      opacity = p;
      transformParts.push(`translateX(${(((1 - p) * -90 + Math.sin(p * Math.PI) * 10) * dir).toFixed(1)}px)`);
      break;
    case "slide-right-dust":
      opacity = p;
      transformParts.push(`translateX(${((1 - p) * -90 * dir).toFixed(1)}px)`);
      innerStyle.filter = `blur(${((1 - p) * 3).toFixed(1)}px)`;
      break;
    case "slide-up-wiggle":
      opacity = p;
      transformParts.push(`translateY(${((1 - p) * 70).toFixed(1)}px)`);
      transformParts.push(`rotate(${(Math.sin(frame / 2) * 5 * (1 - p)).toFixed(1)}deg)`);
      break;
    case "blink-fade":
      opacity = p * (frame % 6 < 3 ? 1 : 0.45);
      break;
    case "border-reveal":
      opacity = p;
      // reveal from the reading-start edge (left for LTR, right for RTL)
      innerStyle.clipPath = rtl
        ? `inset(0 0 0 ${(1 - p) * 100}%)`
        : `inset(0 ${(1 - p) * 100}% 0 0)`;
      innerStyle.borderBottom = `${Math.max(2, style.fontSize * 0.04)}px solid ${style.highlightColor}`;
      break;
  }

  return { opacity, transformParts, innerStyle };
}

// Returns the per-word motion as composable CSS (NO `display`) so it can be
// merged onto the template's OWN element via cloneElement — keeping that element
// the flex item, which preserves template layout (e.g. Podcast flexBasis:100%)
// and the #39 RTL design. Returns null for "none" (no motion to apply).
function wordMotionStyle(
  animation: NonNullable<SubtitleStyle["wordAnimation"]>,
  frame: number,
  fps: number,
  wordStartFrame: number,
  isActive: boolean,
  isPast: boolean,
  rtl: boolean
): React.CSSProperties | null {
  if (animation === "none") return null;

  const fast = animation.includes("fast");
  const dur = Math.max(1, Math.round((fast ? 0.12 : 0.22) * fps));
  const p = easeProgress(frame - wordStartFrame, dur);
  const visible = isPast || isActive || p > 0;
  const dir = rtl ? -1 : 1; // flip horizontal slides so RTL slides in from the right
  const style: React.CSSProperties = { opacity: visible ? 1 : 0 };

  switch (animation) {
    case "fade-in":
    case "fade-in-fast":
      style.opacity = p;
      break;
    case "show-in":
    case "show-in-fast":
      style.opacity = frame >= wordStartFrame ? 1 : 0;
      break;
    case "zoom-in":
      style.opacity = p;
      style.transform = `scale(${(0.72 + p * 0.28).toFixed(3)})`;
      break;
    case "opacity-30":
      style.opacity = isPast || isActive ? 1 : 0.3;
      break;
    case "slide-up":
    case "slide-up-fast":
      style.opacity = p;
      style.transform = `translateY(${((1 - p) * 24).toFixed(1)}px)`;
      break;
    case "white-flash-reveal":
      style.opacity = p;
      if (p < 0.5) {
        style.textShadow = "0 0 18px #fff, 0 0 32px #fff";
        style.filter = `brightness(${(1.8 - p).toFixed(2)})`;
      }
      break;
    case "slide-right-dust":
      style.opacity = p;
      style.transform = `translateX(${((1 - p) * -28 * dir).toFixed(1)}px)`;
      style.filter = `blur(${((1 - p) * 2.5).toFixed(1)}px)`;
      break;
  }

  return style;
}

/**
 * "Typewriter" caption family: the line types out WORD BY WORD in sync with the
 * audio — each word stays hidden until its own timestamp, then reveals. Returns
 * an opacity GATE (multiplied onto the word) or null for non-typewriter entrances.
 */
function typewriterGate(
  entrance: NonNullable<SubtitleStyle["captionAnimation"]>,
  frame: number,
  wordStartFrame: number,
  fps: number
): number | null {
  if (
    entrance !== "typewriter" &&
    entrance !== "typewriter-simple" &&
    entrance !== "slide-left-in-typewriter"
  ) {
    return null;
  }
  if (entrance === "typewriter-simple") return frame >= wordStartFrame ? 1 : 0; // hard cut
  return easeProgress(frame - wordStartFrame, Math.max(1, Math.round(0.08 * fps))); // quick fade in
}

/**
 * Wrap each word in a real DOM <span> that carries dir="auto" (per-word script
 * direction for RTL) and the per-word motion. Templates render CUSTOM components
 * (e.g. HormoziWord) that ignore a `dir` prop and don't read style.opacity, so
 * the motion/dir MUST live on a wrapping DOM node — not be cloned onto them.
 *
 * - No motion and no gate: `display: contents` so the wrapper generates no box
 *   and the template's own element stays the flex item (preserves template
 *   layout, e.g. Podcast flexBasis:100%).
 * - With motion/gate: the wrapper becomes the flex item (inline-block). For a
 *   self-stacking template's emphasis word we forward flexBasis:100% so Podcast
 *   keeps giving that word its own row even while it animates.
 * `gateOpacity` (typewriter) multiplies the wrapper opacity (CSS opacity nests).
 */
function applyWordMotion(
  rendered: React.ReactNode,
  motion: React.CSSProperties | null,
  gateOpacity: number | null,
  stackEmphasis: boolean,
  key: number,
  space: { after: number; y: number } = { after: 0, y: 0 },
  rtl = false,
  /** Sideways nudge so a grown neighbour has room (useWordPush). */
  push: { shift: number; ref: (el: HTMLElement | null) => void } | null = null
): React.ReactNode {
  const padded = space.after > 0 || space.y > 0;
  if (motion == null && gateOpacity == null && !padded && !push) {
    return <span key={key} dir="auto" style={{ display: "contents" }}>{rendered}</span>;
  }
  const style: React.CSSProperties = { display: "inline-block" };
  if (motion) Object.assign(style, motion);
  if (gateOpacity != null) {
    style.opacity = (typeof style.opacity === "number" ? style.opacity : 1) * gateOpacity;
  }
  if (stackEmphasis) {
    style.flexBasis = "100%";
    style.textAlign = "center";
  }
  // Room for a spoken word that scales up / a thick outline (captionWordSpacing).
  if (padded) {
    // Physical side from the BLOCK's direction: the wrapper's own dir="auto"
    // can differ (an English word inside an Arabic line), and the space must
    // land between this word and the next one in the line's flow.
    if (rtl) style.marginLeft = space.after;
    else style.marginRight = space.after;
    style.paddingBlock = space.y;
  }
  if (push && push.shift) {
    style.transform = [`translateX(${push.shift.toFixed(2)}px)`, style.transform].filter(Boolean).join(" ");
  }
  return <span key={key} ref={push?.ref} dir="auto" style={style}>{rendered}</span>;
}

/** How long a block lingers after its last word, clamped to the next block. */
const TAIL_MS = 320;
/** Block fade in/out length, in frames (~0.27s at 30fps so it reads clearly). */
const FADE_FRAMES = 8;

/** Injects bundled caption @font-face rules and blocks render until they load. */
const FontLoader: React.FC = () => {
  const [handle] = useState(() => delayRender("caption-fonts"));

  const load = useCallback(async () => {
    try {
      await Promise.all(
        BUNDLED_CAPTION_FONTS.map((f) => document.fonts.load(`700 64px "${f}"`))
      );
    } catch {
      // fall through — render with whatever resolved rather than hanging
    }
    continueRender(handle);
  }, [handle]);

  useEffect(() => {
    load();
  }, [load]);

  return <style>{captionFontFaces}</style>;
};

type Block = ReturnType<typeof groupCaptionsIntoBlocks>[number];

// A grouped block can straddle a clip boundary (a manual split or trailer cut
// mid-phrase), and its words may then carry DIFFERENT per-clip placements.
// Split each block into runs of same-placement words so every run renders in
// its own clip's position instead of all using the first word's.
const splitByPlacement = (block: Block): Block[] => {
  const out: Block[] = [];
  let run: Block["words"] = [];
  const flush = () => {
    if (run.length) out.push({ words: run, startMs: run[0].startMs, endMs: run[run.length - 1].endMs, text: run.map((w) => w.text).join(" ") });
  };
  let key: string | null = null;
  for (const w of block.words) {
    const k = JSON.stringify(w.placement ?? null);
    if (run.length && k !== key) { flush(); run = []; }
    run.push(w);
    key = k;
  }
  flush();
  return out;
};

/** Every caption block with its place on the timeline, in output frames. */
const placeBlocks = (
  captions: SubtitleConfig["captions"],
  style: SubtitleStyle,
  fps: number
) => {
  const template = getCaptionTemplate(resolveTemplateId(style));
  // A user "Display words" override wins over the template grouping; bump
  // maxChars alongside it so the word count actually drives the block size.
  const grouping = style.maxWords
    ? {
        ...template.grouping,
        maxWords: style.maxWords,
        maxChars: style.maxWords * 14,
      }
    : template.grouping;
  const blocks = groupCaptionsIntoBlocks(captions, grouping).flatMap(splitByPlacement);
  // A phrase emoji (emojiSpan) stays up for every block its phrase touches.
  // Each block remounts, so remember when the phrase's current run started:
  // blocks after the first continue the emoji's motion instead of replaying
  // its entrance every time the caption line changes.
  const spanStarts: Map<string, number>[] = [];
  blocks.forEach((block, i) => {
    const here = new Map<string, number>();
    for (const w of block.words) {
      if (!w.emoji || !w.emojiSpan || here.has(w.emojiSpan)) continue;
      here.set(w.emojiSpan, spanStarts[i - 1]?.get(w.emojiSpan) ?? block.startMs);
    }
    spanStarts.push(here);
  });

  return blocks.map((block, i) => {
    const nextStartMs = blocks[i + 1]?.startMs ?? Infinity;
    const effectiveEndMs = Math.min(nextStartMs, block.endMs + TAIL_MS);
    return {
      key: i,
      block,
      spanStarts: spanStarts[i],
      startFrame: Math.round((block.startMs / 1000) * fps),
      durationFrames: Math.max(
        1,
        Math.round(((effectiveEndMs - block.startMs) / 1000) * fps)
      ),
    };
  });
};

export const Subtitles: React.FC<SubtitlesProps> = ({ config }) => {
  const { fps } = useVideoConfig();
  const { captions, style } = config;
  // Grouping walks every word; memoize so it doesn't re-run every frame.
  const placed = useMemo(() => placeBlocks(captions, style, fps), [captions, style, fps]);
  const isNear = useNearPlayhead();

  return (
    <AbsoluteFill>
      <FontLoader />
      {placed
        .filter((p) => isNear(p.startFrame, p.durationFrames))
        .map(({ key, block, spanStarts, startFrame, durationFrames }) => (
          <Sequence
            key={key}
            from={startFrame}
            durationInFrames={durationFrames}
            layout="none"
          >
            <SubtitleBlock
              block={block}
              config={config}
              durationFrames={durationFrames}
              spanStarts={spanStarts}
            />
          </Sequence>
        ))}
    </AbsoluteFill>
  );
};

interface SubtitleBlockProps {
  block: ReturnType<typeof groupCaptionsIntoBlocks>[number];
  config: SubtitleConfig;
  durationFrames: number;
  /** emojiSpan -> ms its phrase emoji first appeared (for continuing blocks). */
  spanStarts: Map<string, number>;
}

const SubtitleBlock: React.FC<SubtitleBlockProps> = ({
  block,
  config,
  durationFrames,
  spanStarts,
}) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const { style, position } = config;

  const template = getCaptionTemplate(resolveTemplateId(style));
  // The user's font choice wins; the template's font is only the fallback
  // (picking a style already sets style.fontFamily to its signature font).
  const fontStack = getFontStack(style.fontFamily ?? template.font);
  const uppercase = style.uppercase ?? template.uppercase ?? false;

  const currentTimeMs = block.startMs + (frame / fps) * 1000;
  const activeIndex = getActiveWordIndex(block.words, currentTimeMs);
  // RTL blocks (Arabic/Hebrew/etc.) flow right-to-left; with flex-direction:row
  // this reverses the visual word order. Per-word dir="auto" keeps a stray
  // Latin word inside an Arabic line (or vice-versa) correctly oriented.
  const blockDir = dominantDir(block.words);

  // The block's "key" word for size-contrast templates (e.g. Podcast): a
  // manually highlighted word wins, otherwise the longest word stands in.
  const emphasisIndex = (() => {
    const hi = block.words.findIndex((w) => w.highlight === true);
    if (hi >= 0) return hi;
    let idx = 0;
    let len = -1;
    block.words.forEach((w, j) => {
      const l = w.text.replace(/[^\p{L}\p{N}]/gu, "").length;
      if (l > len) {
        len = l;
        idx = j;
      }
    });
    return idx;
  })();

  // Caption placement: a PER-CLIP override (carried on this block's words by
  // remapCaptions) wins as a unit; otherwise the global config position/x,y is
  // used (fully back-compat). With both x/y it's free-dragged; else a preset.
  const placement = block.words[0]?.placement;
  const placeX = placement ? placement.x : config.x;
  const placeY = placement ? placement.y : config.y;
  const placePosition = placement?.position ?? position;
  const freePlaced = typeof placeX === "number" && typeof placeY === "number";
  const outerStyle: React.CSSProperties = freePlaced
    ? {
        position: "absolute",
        left: `${(placeX as number) * 100}%`,
        top: `${(placeY as number) * 100}%`,
        // A fixed width centered on the drag point so the inner block's
        // percentage maxWidth resolves predictably and long captions wrap
        // the same way they do in the preset layouts. Smart placement narrows
        // this (maxWidthPct) so a side caption fits the negative space.
        width: `${Math.round((placement?.maxWidthPct ?? config.maxWidthPct ?? 0.88) * 100)}%`,
        display: "flex",
        justifyContent: "center",
      }
    : {
        position: "absolute",
        left: 0,
        right: 0,
        display: "flex",
        justifyContent: "center",
        ...(POSITION_MAP[placePosition] ?? POSITION_MAP.bottom),
      };
  const containerStyle = { ...captionOutlineStyle(template, style), ...(template.containerStyle?.(style) ?? {}) };
  // Generic vertical stacking: lay the words out in a centered column. Templates
  // that draw their own stack (podcast's emphasis-aware layout) opt out and keep
  // the row-wrap container.
  const columnStack = !template.selfStacks && style.verticalStack === true;

  // Above/below emojis render once per line (centered over the block), not per
  // word. Inline emojis stay baked into the word text below. "none" → no emojis.
  const emojiPlacement = style.emojiPlacement ?? "above-word";
  const emojiAnimation = style.emojiAnimation ?? "pop-in";
  // Styles that animate their own words skip the extra word animation, so the
  // two entrances don't stack on top of each other.
  const wordAnimation = template.ownWordMotion ? "none" : style.wordAnimation ?? "none";
  // Animated is chosen per emoji in the picker, so each one carries its own
  // flag. Anything Google has no artwork for stays the plain character.
  // A phrase emoji is carried by every word of its phrase but shows once per
  // block: only the first of its words in this block draws it.
  const firstOfSpan = block.words.map(
    (w, j) => !!w.emoji && (!w.emojiSpan || block.words.findIndex((o) => o.emoji && o.emojiSpan === w.emojiSpan) === j)
  );
  const lineEmojis =
    emojiPlacement === "above-word" || emojiPlacement === "below-word"
      ? block.words
          .filter((_, j) => firstOfSpan[j])
          .map((w) => ({
            char: w.emoji as string,
            animated: w.emojiAnimated === true,
            // Frames since the phrase emoji first appeared, so its motion
            // carries on from the previous block instead of restarting.
            frameOffset: w.emojiSpan
              ? Math.round((((block.startMs - (spanStarts.get(w.emojiSpan) ?? block.startMs)) / 1000) * fps))
              : 0,
          }))
      : [];

  // Block entrance animation (layers over the per-word template animation).
  // Existing templates already have their own word personality, so default to
  // no block fade. User-selected caption animations opt into motion.
  const entrance = style.captionAnimation ?? "none";
  const motion = captionMotion(entrance, style, frame, fps, durationFrames, blockDir === "rtl");
  const transform =
    [freePlaced ? "translate(-50%, -50%)" : "", ...motion.transformParts]
      .filter(Boolean)
      .join(" ") || undefined;

  // Text as drawn (punctuation stripped unless enabled, inline emoji added).
  const wordTexts = block.words.map((word, i) => {
    const text =
      // Off by default: captions read cleaner without trailing periods and
      // commas, and that is what people want the moment they turn them on.
      style.punctuation !== true
        ? word.text.replace(/[.,!?;:…؟،؛۔]+$/u, "")
        : word.text;
    // Inline keeps the emoji baked into the word; above/below are rendered
    // once per line in the emoji row below, so the word renders plain here.
    return firstOfSpan[i] && emojiPlacement === "inline" ? `${text} ${word.emoji}` : text;
  });
  const spacing = captionWordSpacing(template, wordTexts, style, uppercase);
  // The spoken word (and any highlighted keyword) is drawn bigger; nudge the
  // words beside it aside by just that much while it is big.
  const pushing = !columnStack && (template.activeScale ?? 1) > 1;
  const growth = block.words.map((w, i) =>
    pushing
      ? wordGrowth(
          template,
          i === activeIndex,
          w.highlight === true,
          frame,
          Math.round(((w.startMs - block.startMs) / 1000) * fps),
          fps
        )
      : 0
  );
  const wordPush = useWordPush(block.words.length, growth, template.growFrom);

  // Only the explicit fade preset fades out at the tail. Other Submagic-style
  // choices keep their settled pose until the next caption block replaces them.
  const fade = Math.min(FADE_FRAMES, Math.floor((durationFrames - 1) / 2));
  const opacity =
    entrance === "fade" && fade >= 1
      ? interpolate(
          frame,
          [0, fade, durationFrames - fade, durationFrames],
          [0, 1, 1, 0],
          { extrapolateLeft: "clamp", extrapolateRight: "clamp" }
        )
      : motion.opacity;

  return (
    <div
      style={{
        ...outerStyle,
        transform,
        opacity,
        filter: blockFilter(style),
      }}
    >
      <div
        className="ph-mask"
        style={{
          position: "relative",
          display: "flex",
          flexDirection: columnStack ? "column" : "row",
          flexWrap: "wrap",
          justifyContent: "center",
          alignItems: "center",
          direction: blockDir === "rtl" ? "rtl" : "ltr",
          gap: `${Math.round(style.fontSize * 0.12)}px ${Math.round(
            style.fontSize * 0.28 * (style.wordSpacing ?? 1)
          )}px`,
          maxWidth: "88%",
          // letter-spacing is inherited, so this reaches every word span that
          // doesn't set its own tracking. ponytail: a few effect styles bake
          // their own letterSpacing and won't follow this slider.
          ...(style.letterSpacing != null
            ? { letterSpacing: `${style.letterSpacing}em` }
            : {}),
          ...motion.innerStyle,
          ...containerStyle,
        }}
      >
        {block.words.map((word, i) => {
          const wordStartFrame = Math.round(
            ((word.startMs - block.startMs) / 1000) * fps
          );
          const wordEndFrame = Math.round(
            ((word.endMs - block.startMs) / 1000) * fps
          );
          const isActive = i === activeIndex;
          const isPast = i < activeIndex;
          // Keyword highlight: words flagged `highlight` get the active-word
          // treatment (which is driven by style.highlightColor in every
          // template) even when they aren't the word being spoken. We only
          // force it once the word has appeared (frame >= its start) so entry
          // animations are settled and we don't render a mid-animation pose on
          // a word that hasn't been reached yet. The genuinely active word
          // always wins so its live animation is never overridden.
          const highlighted = word.highlight === true;
          const forceHighlight = highlighted && !isActive && frame >= wordStartFrame;
          const renderedText = wordTexts[i];
          const renderedWord = template.renderWord({
            word: renderedText,
            isActive: isActive || forceHighlight,
            isPast,
            frame,
            fps,
            wordStartFrame,
            wordEndFrame,
            style,
            fontStack,
            uppercase,
            seed: Math.round(word.startMs),
            isEmphasis: i === emphasisIndex,
            accentColor: word.accentColor,
          });

          // Compose the per-word animation onto the template's OWN element (no
          // wrapper box) so it stays the flex item — preserving template layout
          // (Podcast flexBasis:100%) and the #39 RTL design. dir="auto" handles
          // per-word script direction; container `direction` (dominantDir) sets
          // word order for RTL blocks.
          const motion = wordMotionStyle(
            wordAnimation,
            frame,
            fps,
            wordStartFrame,
            isActive,
            isPast,
            blockDir === "rtl"
          );
          // Typewriter caption animations type the line out word-by-word in sync
          // with speech (gates each word's opacity by its timestamp).
          const gate = typewriterGate(entrance, frame, wordStartFrame, fps);
          // When the wrapper becomes the flex item (motion/gate present), forward
          // Podcast's emphasis-word flexBasis so its vertical stack survives.
          const stackEmphasis =
            template.selfStacks === true &&
            i === emphasisIndex &&
            style.verticalStack !== false;

          const word_ = applyWordMotion(
            renderedWord,
            motion,
            gate,
            stackEmphasis,
            i,
            // a column stack has no side-by-side neighbours to make room for
            { after: columnStack ? 0 : spacing.after[i], y: spacing.y },
            blockDir === "rtl",
            pushing ? { shift: wordPush.shifts[i], ref: wordPush.ref(i) } : null
          );
          // Subtitle style: keep the subtitle's own line break (a full-width,
          // zero-height flex item starts the next line; the negative margin
          // cancels the extra row gap it would add).
          const lineBreak =
            template.id === "subtitle" && word.lineBreak === true && !columnStack && i < block.words.length - 1;
          return lineBreak ? (
            <React.Fragment key={i}>
              {word_}
              <div style={{ flexBasis: "100%", height: 0, marginBottom: -Math.round(style.fontSize * 0.12) }} />
            </React.Fragment>
          ) : (
            word_
          );
        })}
        {lineEmojis.length > 0 && (
          <div style={emojiRowStyle(style, emojiPlacement as "above-word" | "below-word")}>
            {lineEmojis.map(({ char, animated, frameOffset }, k) => {
              const itemStyle = emojiItemStyle(style, emojiPlacement as "above-word" | "below-word", emojiAnimation, frame + frameOffset, fps);
              const slug = animated ? animatedSlug(char) : null;
              return slug ? (
                // Keyed by slug as well as position: when the emoji in this
                // slot changes, the item starts fresh instead of keeping the
                // previous one's artwork (or its failure to load).
                <AnimatedEmojiItem key={`${slug}:${k}`} char={char} slug={slug} itemStyle={itemStyle} />
              ) : (
                <span key={k} style={itemStyle}>
                  {char}
                </span>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
};
