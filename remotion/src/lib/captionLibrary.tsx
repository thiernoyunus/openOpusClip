/**
 * Caption styles from AI Video Library (https://github.com/Aaryan6/ai-video-library),
 * its GSAP timelines re-expressed as frame math and re-timed to each spoken word.
 *
 * Unlike the styles in captionTemplates.tsx, these lay out the whole caption
 * (rows of different sizes, a box that grows, a pen circle), so they use
 * `renderBlock` instead of `renderWord`.
 *
 * Its licence:
 * MIT License. Copyright (c) 2026 Aaryan6
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
import React from "react";
import { continueRender, delayRender, Easing, getRemotionEnvironment, interpolateColors, random } from "remotion";
import type { BlockRenderArgs, BlockWord, CaptionTemplate } from "./captionTemplates";
import type { SubtitleStyle } from "./types";
import { CAPTION_STOPWORDS } from "./captions";
import { getFontStack } from "./fonts";

type CSS = React.CSSProperties;

// --- timing -----------------------------------------------------------------

const cubicOut = Easing.out(Easing.cubic);
const quartOut = Easing.out(Easing.poly(4));
const expoOut = Easing.out(Easing.exp);
const backOut = (overshoot: number) => Easing.out(Easing.back(overshoot));

/** 0 -> 1 over `seconds`, starting `t` frames ago. */
function ease(t: number, seconds: number, fps: number, easing: (x: number) => number = cubicOut): number {
  const x = t / (seconds * fps);
  return x <= 0 ? 0 : x >= 1 ? 1 : easing(x);
}
const mix = (from: number, to: number, p: number) => from + (to - from) * p;
const blur = (px: number) => (px > 0.1 ? `blur(${px.toFixed(1)}px)` : undefined);
const px = (n: number) => `${n.toFixed(1)}px`;

/** The usual entrance: rise `y` px, from `scale`, out of `soft` px of blur. */
function enter(p: number, o: { y?: number; x?: number; scale?: number; soft?: number }, after = ""): CSS {
  return {
    opacity: Math.min(1, Math.max(0, p)),
    transform: `translate(${px((o.x ?? 0) * (1 - p))}, ${px((o.y ?? 0) * (1 - p))}) scale(${mix(o.scale ?? 1, 1, p).toFixed(3)}) ${after}`,
    filter: blur((o.soft ?? 0) * (1 - p)),
  };
}

// --- layout -----------------------------------------------------------------

type Role = "lead" | "big" | "tail";
interface Row {
  role: Role;
  words: BlockWord[];
}

const core = (text: string) => text.replace(/[^\p{L}\p{N}$%]/gu, "");
const isFiller = (text: string) => CAPTION_STOPWORDS.has(core(text).toLowerCase());

/**
 * The run of words that gets the big treatment: the highlighted ones, else a
 * number, else the longest word that means something. `late` prefers the last
 * such word, for styles that build up to it.
 */
function keyRun(words: BlockWord[], late = false): [first: number, last: number] {
  const first = words.findIndex((w) => w.highlight);
  if (first >= 0) {
    let last = first;
    while (words[last + 1]?.highlight) last++;
    return [first, last];
  }
  let best = words.length - 1;
  let score = -1;
  words.forEach((w, i) => {
    const text = core(w.text);
    const s = isFiller(w.text) ? 0 : late ? 1 : /\d/.test(text) ? 100 : text.length;
    if (s > score || (late && s === score)) [score, best] = [s, i];
  });
  return [best, best];
}

/** Small words, the key word on its own row, small words. "Word stacking" overrides it. */
function rowsOf({ words, style }: BlockRenderArgs, late = false): Row[] {
  const [first, last] = keyRun(words, late);
  const role = (i: number): Role => (i < first ? "lead" : i > last ? "tail" : "big");
  const rows: Row[] = [];
  words.forEach((w, i) => {
    const row = rows[rows.length - 1];
    if (row && style.verticalStack !== true && (style.verticalStack === false || row.role === role(i))) row.words.push(w);
    else rows.push({ role: role(i), words: [w] });
  });
  // everything on one row: draw it as one size, or the row would look broken
  if (style.verticalStack === false && rows.length === 1 && words.length > 1) rows[0].role = "lead";
  return rows;
}

/**
 * `ratio` x the caption size, or less when the row's longest word wouldn't fit
 * the frame. `em` is about how wide one letter of the font is.
 * ponytail: sized for a 1080-wide canvas; a caption squeezed beside a speaker can overflow.
 */
function fit(style: SubtitleStyle, words: BlockWord[], ratio: number, em: number): number {
  const letters = Math.max(1, ...words.map((w) => Array.from(w.text).length));
  return Math.round(Math.min(style.fontSize * ratio, 900 / (letters * (em + (style.letterSpacing ?? 0)))));
}

/** The style's own tracking / weight / caps, until the user sets one. */
const track = (style: SubtitleStyle, em: number) => `${style.letterSpacing ?? em}em`;
const weight = (style: SubtitleStyle, w: number) => style.fontWeight ?? w;
const caps = (style: SubtitleStyle, on: boolean): CSS["textTransform"] => (style.uppercase ?? on ? "uppercase" : "none");

const Stack: React.FC<{ children: React.ReactNode; css?: CSS }> = ({ children, css }) => (
  <div style={{ position: "relative", display: "flex", flexDirection: "column", alignItems: "center", ...css }}>{children}</div>
);

/** A row of words that wraps when it must. */
const Line: React.FC<{ args: BlockRenderArgs; size: number; children: React.ReactNode; gap?: number; css?: CSS }> = ({ args, size, children, gap = 0.24, css }) => (
  <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "center", alignItems: "baseline", columnGap: Math.round(size * gap * (args.style.wordSpacing ?? 1)), fontFamily: args.fontStack, fontSize: size, lineHeight: 1, ...css }}>{children}</div>
);

/** One word. `dir` keeps an Arabic word inside an English line (or the reverse) in order. */
const Word: React.FC<{ css: CSS; children: React.ReactNode }> = ({ css, children }) => (
  <span dir="auto" style={{ display: "inline-block", ...css }}>{children}</span>
);

/**
 * The word cut into letters that can move on their own, or whole when cutting
 * would break it: joined scripts (Arabic, Hindi) and emoji.
 */
function letters(text: string): string[] {
  return /^[\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Greek}\p{N}\p{P}\p{Sc}]+$/u.test(text) ? Array.from(text) : [text];
}

const gradientText = (image: string): CSS => ({ backgroundImage: image, WebkitBackgroundClip: "text", backgroundClip: "text", WebkitTextFillColor: "transparent", color: "transparent" });
/**
 * Text filled with a gradient. An outline would cover such a fill, so when the
 * user adds one it is drawn by a copy of the word behind it.
 */
const GradientWord: React.FC<{ style: SubtitleStyle; image: string; pad: string; children: React.ReactNode }> = ({ style, image, pad, children }) => (
  <>
    {style.borderWidth > 0 && <span aria-hidden style={{ position: "absolute", left: 0, top: 0, padding: pad, whiteSpace: "nowrap", color: style.borderColor }}>{children}</span>}
    <span style={{ position: "relative", display: "inline-block", padding: pad, WebkitTextStrokeWidth: 0, ...gradientText(image) }}>{children}</span>
  </>
);
const tint = (color: string, percent: number, other: string) => `color-mix(in srgb, ${color} ${percent}%, ${other})`;

const SHADOW = "0 4px 22px rgba(0,0,0,0.5)";
const SERIF = getFontStack("Instrument Serif");

interface Box { left: number; top: number; right: number; bottom: number }

/**
 * A box that widens as each word is spoken. The words always keep their final
 * places (nothing re-centres); only the box behind them grows, so it has to know
 * where they sit. Measured like useWordPush() does it.
 */
const GrowingBox: React.FC<{
  args: BlockRenderArgs;
  words?: BlockWord[];
  size?: number;
  pad: [x: number, y: number];
  seconds: number;
  box: CSS;
  css: CSS;
  renderWord: (w: BlockWord, i: number) => React.ReactNode;
}> = ({ args, words = args.words, size = args.style.fontSize, pad: [padX, padY], seconds, box, css, renderWord }) => {
  const { frame, fps, style } = args;
  const els = React.useRef<(HTMLElement | null)[]>([]);
  const [places, setPlaces] = React.useState<Box[]>([]);
  React.useLayoutEffect(() => {
    const next = els.current.slice(0, words.length).flatMap((el) =>
      el ? [{ left: el.offsetLeft, top: el.offsetTop, right: el.offsetLeft + el.offsetWidth, bottom: el.offsetTop + el.offsetHeight }] : []
    );
    if (JSON.stringify(next) !== JSON.stringify(places)) setPlaces(next);
  });
  // The first measure can happen before the caption font has loaded: measure
  // again then, and hold the exported frame until that is done.
  const [, measureAgain] = React.useReducer((n: number) => n + 1, 0);
  React.useLayoutEffect(() => {
    if (document.fonts.status === "loaded") return;
    const handle = getRemotionEnvironment().isRendering ? delayRender("caption box size") : null;
    let live = true;
    document.fonts.ready.then(() => {
      if (live) measureAgain();
      if (handle !== null) requestAnimationFrame(() => continueRender(handle));
    });
    return () => { live = false; };
  }, [args.fontStack]);
  const around = (n: number): Box => {
    const p = places.slice(0, n);
    return { left: Math.min(...p.map((b) => b.left)), top: Math.min(...p.map((b) => b.top)), right: Math.max(...p.map((b) => b.right)), bottom: Math.max(...p.map((b) => b.bottom)) };
  };
  const spoken = words.filter((w) => frame >= w.start).length;
  let now: Box | null = null;
  if (spoken > 0 && places.length === words.length) {
    now = around(spoken);
    if (spoken > 1) {
      const was = around(spoken - 1);
      const p = ease(frame - words[spoken - 1].start + 1, seconds, fps, quartOut);
      const to = now;
      now = { left: mix(was.left, to.left, p), top: mix(was.top, to.top, p), right: mix(was.right, to.right, p), bottom: mix(was.bottom, to.bottom, p) };
    }
  }
  const [l, t, right, b] = now ? [now.left - padX, now.top - padY, now.right + padX, now.bottom + padY] : [0, 0, 0, 0];
  return (
    <div style={{ position: "relative" }}>
      {now && <div style={{ position: "absolute", left: l, top: t, width: right - l, height: b - t, ...box }} />}
      {/* Clipped to the box, so a word never shows before the box has reached it. */}
      <div style={{ position: "relative", display: "flex", flexWrap: "wrap", justifyContent: "flex-start", alignItems: "center", padding: `${px(padY)} ${px(padX)}`, columnGap: Math.round(size * 0.24 * (style.wordSpacing ?? 1)), fontFamily: args.fontStack, fontSize: size, lineHeight: 1.15, ...(style.verticalStack ? { flexDirection: "column", alignItems: "flex-start" } : {}), clipPath: `polygon(${px(l)} ${px(t)}, ${px(right)} ${px(t)}, ${px(right)} ${px(b)}, ${px(l)} ${px(b)})`, ...css }}>
        {words.map((w, i) => (
          <span key={i} ref={(el) => { els.current[i] = el; }} style={{ position: "relative", display: "inline-block", opacity: frame >= w.start ? 1 : 0 }}>
            {renderWord(w, i)}
          </span>
        ))}
      </div>
    </div>
  );
};

// --- key word on its own row ------------------------------------------------

/**
 * Most of the library's looks are this: small words, one big word, small words,
 * each row with its own type and entrance.
 */
function lockup(look: (args: BlockRenderArgs, row: Row, w: BlockWord, size: number) => { css: CSS; text?: React.ReactNode }, o: {
  size: Record<Role, number>;
  /** Rough letter width of the big row's font, in em. */
  em: number;
  late?: boolean;
  /** Per row: tighten, offset, align. */
  line?: Partial<Record<Role, CSS>>;
}) {
  return (args: BlockRenderArgs) => (
    <Stack>
      {rowsOf(args, o.late).map((row, r) => {
        const size = fit(args.style, row.words, o.size[row.role], o.em);
        return (
          <Line key={r} args={args} size={size} css={o.line?.[row.role]}>
            {row.words.map((w, i) => {
              const { css, text } = look(args, row, w, size);
              return <Word key={i} css={css}>{text ?? w.text}</Word>;
            })}
          </Line>
        );
      })}
    </Stack>
  );
}

const amberGlow = lockup(({ style, frame, fps }, { role }, w) => {
  const t = frame - w.start;
  if (role === "big") {
    return { css: { ...enter(ease(t, 0.5, fps, expoOut), { y: 30, scale: 1.22, soft: 14 }, "skewX(-9deg)"), fontWeight: weight(style, 900), letterSpacing: track(style, -0.04), textTransform: caps(style, true), color: style.highlightColor, textShadow: `0 0 22px ${tint(style.highlightColor, 45, "transparent")}, 0 4px 18px rgba(0,0,0,0.55)` } };
  }
  return { css: { ...enter(ease(t, 0.32, fps), { y: 16, soft: 8 }), fontWeight: weight(style, 650), letterSpacing: track(style, -0.015), textTransform: caps(style, false), color: style.fontColor, textShadow: "0 2px 14px rgba(0,0,0,0.6)" } };
}, { size: { lead: 0.62, big: 1.45, tail: 0.62 }, em: 0.68, line: { tail: { marginTop: 10 } } });

/** Light blue to blue, from the highlight colour. */
const sky = (color: string) => `linear-gradient(180deg, ${tint(color, 45, "#9BFFFF")} 12%, ${color} 84%)`;

const blueRise = lockup(({ style, frame, fps }, { role }, w) => ({
  text: role === "big" ? <GradientWord style={style} image={sky(style.highlightColor)} pad="0 0.05em">{w.text}</GradientWord> : undefined,
  css: {
    ...enter(ease(frame - w.start, 0.2, fps, Easing.linear), { y: 50 }),
    fontWeight: weight(style, 640), letterSpacing: track(style, -0.044), textTransform: caps(style, true),
    ...(role === "big" ? { margin: "0 -0.05em" } : { color: style.fontColor, textShadow: SHADOW }),
  },
}), { size: { lead: 1, big: 1.2, tail: 1 }, em: 0.66 });

const letterWave = lockup(({ style, frame, fps }, { role, words }, w) => {
  const t = frame - w.start;
  if (role === "big") {
    return { css: { ...enter(ease(t, 0.17, fps, Easing.linear), { y: 50 }), fontWeight: weight(style, 640), letterSpacing: track(style, -0.044), textTransform: caps(style, true), margin: "0 -0.05em" }, text: <GradientWord style={style} image={sky(style.highlightColor)} pad="0 0.05em">{w.text}</GradientWord> };
  }
  return {
    css: { fontWeight: weight(style, w === words[words.length - 1] ? 700 : 500), letterSpacing: track(style, -0.045), textTransform: caps(style, false), color: style.fontColor, textShadow: SHADOW, whiteSpace: "pre" },
    // letters swell off the baseline, one frame apart
    text: letters(w.text).map((c, i) => (
      <span key={i} style={{ display: "inline-block", transformOrigin: "50% 86%", opacity: t - i >= 0 ? 1 : 0, transform: `scale(${ease(t - i + 1, 0.36, fps, backOut(1.45)).toFixed(3)})` }}>{c}</span>
    )),
  };
}, { size: { lead: 0.85, big: 1.5, tail: 0.85 }, em: 0.66, line: { lead: { alignSelf: "flex-start" }, tail: { alignSelf: "flex-end" } } });

const slideStack = lockup(({ style, frame, fps, rtl }, { role, words }, w) => {
  const t = frame - w.start;
  const big = role === "big";
  return {
    css: {
      ...(big ? enter(ease(t, 0.15, fps, Easing.linear), { y: 50 }) : enter(ease(t, 0.17, fps, Easing.linear), { x: rtl ? 50 : -50 })),
      fontWeight: weight(style, big ? 640 : role === "tail" && w === words[words.length - 1] ? 700 : 500),
      letterSpacing: track(style, -0.045), textTransform: caps(style, big), color: big ? style.highlightColor : style.fontColor, textShadow: SHADOW,
    },
  };
}, { size: { lead: 0.85, big: 1.5, tail: 0.9 }, em: 0.66, line: { lead: { alignSelf: "flex-start" }, tail: { alignSelf: "flex-end" } } });

const letterBlur = lockup(({ style, frame, fps }, { role }, w, size) => {
  const big = role === "big";
  return {
    css: { fontWeight: weight(style, big ? 900 : 300), letterSpacing: track(style, big ? -0.032 : -0.045), textTransform: caps(style, big), textShadow: "0 0 14px rgba(255,255,255,0.3), 0 0 60px rgba(255,255,255,0.42)", whiteSpace: "pre" },
    text: letters(w.text).map((c, i) => {
      const t = frame - w.start - i * 0.016 * fps;
      const p = ease(t, 0.3, fps);
      return <span key={i} style={{ display: "inline-block", ...enter(p, { y: size * 0.16, soft: Math.min(26, size * 0.16) }), color: interpolateColors(ease(t - 0.04 * fps, 0.32, fps), [0, 1], [style.highlightColor, style.fontColor]) }}>{c}</span>;
    }),
  };
}, { size: { lead: 0.95, big: 2, tail: 0.95 }, em: 0.7, line: { lead: { alignSelf: "flex-start" }, big: { lineHeight: 0.9 }, tail: { alignSelf: "flex-end" } } });

const goldHero = lockup(({ style, frame, fps, rtl }, { role }, w) => {
  const t = frame - w.start;
  if (role !== "big") {
    return { css: { ...enter(ease(t, 0.34, fps), { y: 14, soft: 22 }), fontWeight: weight(style, 400), letterSpacing: track(style, -0.02), textTransform: caps(style, false), color: style.fontColor, textShadow: SHADOW } };
  }
  const wipe = 170 * ease(t, 0.42, fps, Easing.out(Easing.quad));
  const mask = wipe < 170 ? `linear-gradient(${rtl ? 270 : 90}deg, #000 ${(wipe - 70).toFixed(0)}%, transparent ${wipe.toFixed(0)}%)` : undefined;
  const gold = style.highlightColor;
  return { css: { ...enter(ease(t, 0.36, fps), { y: 38, soft: 10 }), fontWeight: weight(style, 700), letterSpacing: track(style, -0.03), textTransform: caps(style, false), WebkitMaskImage: mask, maskImage: mask, margin: "-0.12em -0.04em -0.2em" }, text: <GradientWord style={style} pad="0.12em 0.04em 0.2em" image={`linear-gradient(60deg, ${gold} 18%, ${tint(gold, 40, "#FFF05C")} 42%, ${gold} 66%)`}>{w.text}</GradientWord> };
}, { size: { lead: 0.95, big: 2.1, tail: 0.95 }, em: 0.6 });

const mixedType = (args: BlockRenderArgs) => {
  const { style, frame, fps } = args;
  const rows = rowsOf(args);
  // one word outside the big row is written in glowing script
  const small = rows.filter((r) => r.role !== "big").flatMap((r) => r.words);
  const script = [...small].reverse().find((w) => !isFiller(w.text));
  return (
    <Stack>
      {rows.map((row, r) => {
        const big = row.role === "big";
        const size = big ? fit(style, row.words, 3.1, 0.47) : style.fontSize;
        return (
          <Line key={r} args={args} size={size} css={{ alignItems: "center", ...(big ? { lineHeight: 1.12 } : {}) }}>
            {row.words.map((w, i) => {
              const p = ease(frame - w.start, 0.3, fps);
              if (w === script) return <Word key={i} css={{ ...enter(p, { y: 20, soft: 12 }), fontFamily: getFontStack("Pinyon Script"), fontSize: "2em", lineHeight: 0.8, padding: "0 0.1em", color: style.highlightColor, textShadow: `0 0 14px ${tint(style.highlightColor, 45, "transparent")}, 0 0 60px ${tint(style.highlightColor, 50, "transparent")}` }}>{w.text}</Word>;
              return <Word key={i} css={{ ...enter(p, big ? { scale: 1.2, soft: 14 } : { y: 14, soft: 8 }), fontFamily: big ? getFontStack("Anton") : undefined, fontWeight: big ? 400 : weight(style, 600), letterSpacing: track(style, big ? -0.012 : -0.03), textTransform: caps(style, big), color: style.fontColor, textShadow: SHADOW }}>{w.text}</Word>;
            })}
          </Line>
        );
      })}
    </Stack>
  );
};

const scriptBlend = lockup(({ style, frame, fps }, { role }, w) => {
  const t = frame - w.start;
  if (role === "big") {
    // Light where the picture is dark, and the opposite colour where it is bright.
    return { css: { ...enter(ease(t, 0.28, fps, Easing.linear), { soft: 34 }), transform: undefined, fontFamily: getFontStack("Pinyon Script"), fontWeight: 400, letterSpacing: track(style, 0), color: style.highlightColor, WebkitTextStroke: `0.02em ${style.highlightColor}`, mixBlendMode: "difference", padding: "0 0.15em" } };
  }
  return { css: { ...enter(ease(t, 0.16, fps, Easing.linear), { soft: 12 }), transform: undefined, position: "relative", zIndex: 1, fontWeight: weight(style, 700), letterSpacing: track(style, -0.04), textTransform: caps(style, false), color: style.fontColor } };
}, { size: { lead: 0.95, big: 2.8, tail: 1.3 }, em: 0.42, line: { lead: { alignSelf: "flex-start", marginBottom: "-0.3em" }, big: { lineHeight: 0.85 }, tail: { marginTop: "-0.25em" } } });

// --- key word at the end of the line ----------------------------------------

const PEN = "M352 36 C300 2 118 -4 46 34 C-16 68 8 134 122 150 C236 166 392 150 396 86 C399 32 286 8 164 13 C104 16 66 28 34 50";

const scribbleCircle = lockup(({ style, frame, fps }, { role }, w) => {
  const t = frame - w.start;
  if (role !== "big") {
    return { css: { ...enter(ease(t, 0.24, fps, quartOut), { y: 34 }), fontWeight: weight(style, 760), letterSpacing: track(style, -0.05), textTransform: caps(style, false), color: style.fontColor, textShadow: SHADOW } };
  }
  const p = ease(t, 0.34, fps, expoOut);
  const drawn = ease(t - 0.18 * fps, 0.52, fps, Easing.inOut(Easing.quad));
  return {
    css: { position: "relative", margin: "0.05em 0.25em 0.12em" },
    text: (
      <>
        <span style={{ display: "inline-block", ...enter(p, { y: 46 }, `rotate(${(4 * (1 - p)).toFixed(1)}deg)`), fontFamily: SERIF, fontStyle: "italic", fontWeight: 400, letterSpacing: track(style, -0.03), textTransform: caps(style, false), padding: "0 0.06em", color: style.fontColor, textShadow: SHADOW }}>{w.text}</span>
        <svg viewBox="0 0 400 160" preserveAspectRatio="none" style={{ position: "absolute", left: "-21%", top: "-4%", width: "142%", height: "124%", overflow: "visible" }}>
          <path d={PEN} pathLength={1} fill="none" stroke={style.highlightColor} strokeWidth={7} strokeLinecap="round" strokeDasharray="1 2" strokeDashoffset={(1 - drawn).toFixed(3)} opacity={drawn > 0 ? 1 : 0} vectorEffect="none" />
        </svg>
      </>
    ),
  };
}, { size: { lead: 1, big: 2.2, tail: 1 }, em: 0.5, late: true });

const reflection = (args: BlockRenderArgs) => {
  const { style, frame, fps } = args;
  const fade = "linear-gradient(to top, #000, rgba(0,0,0,0.25) 45%, transparent 78%)";
  return (
    <Stack>
      {rowsOf(args, true).map((row, r) => {
        if (row.role !== "big") {
          return (
            <Line key={r} args={args} size={Math.round(style.fontSize * 1.25)} gap={0.2} css={{ fontFamily: SERIF, fontStyle: "italic" }}>
              {row.words.map((w, i) => <Word key={i} css={{ ...enter(ease(frame - w.start, 0.3, fps), { y: 24 }), letterSpacing: track(style, -0.02), textTransform: caps(style, false), color: style.fontColor, textShadow: SHADOW }}>{w.text}</Word>)}
            </Line>
          );
        }
        const size = fit(style, row.words, 1.9, 0.72);
        const t = frame - row.words[0].start;
        // Capitals stand on the surface; letters with tails need the full line.
        const tails = args.rtl || caps(style, true) === "none";
        const height = tails ? "1.25em" : "0.78em";
        const edge = ease(t, 0.3, fps) * (1 - ease(t - 0.4 * fps, 0.4, fps));
        // Both halves move away from the same line, so they always meet at the surface.
        const half = (mirror: boolean) => (
          <div aria-hidden={mirror} style={{ height, overflow: "hidden", ...(mirror ? { transform: "scaleY(-1)", marginTop: 6, opacity: 0.5, WebkitMaskImage: fade, maskImage: fade } : {}) }}>
            <Line args={args} size={size} css={{ flexWrap: "nowrap", ...(tails ? { lineHeight: 1.25 } : { marginTop: "-0.14em" }) }}>
              {row.words.map((w, i) => (
                <Word key={i} css={{ transform: `translateY(${((1 - ease(frame - w.start, 0.5, fps, expoOut)) * 105).toFixed(1)}%)`, opacity: frame >= w.start ? 1 : 0, fontWeight: weight(style, 800), letterSpacing: track(style, -0.035), textTransform: caps(style, true), whiteSpace: "nowrap", color: style.highlightColor, filter: mirror ? "blur(2px)" : undefined }}>{w.text}</Word>
              ))}
            </Line>
          </div>
        );
        return (
          <div key={r} style={{ position: "relative", fontSize: size, lineHeight: 1 }}>
            {half(false)}
            <div style={{ position: "absolute", left: 0, right: 0, top: height, height: 3, transform: `scaleX(${edge.toFixed(3)})`, background: `linear-gradient(90deg, transparent, ${style.highlightColor}, transparent)` }} />
            {half(true)}
          </div>
        );
      })}
    </Stack>
  );
};

const selectionBox = (args: BlockRenderArgs) => {
  const { style, frame, fps, rtl } = args;
  const blue = style.highlightColor;
  return (
    <Stack css={{ alignItems: "flex-start" }}>
      {rowsOf(args, true).map((row, r) => {
        const shared: CSS = { textTransform: caps(style, false), color: style.fontColor, textShadow: SHADOW };
        if (row.role !== "big") {
          return (
            <Line key={r} args={args} size={style.fontSize} css={row.role === "tail" ? { marginTop: "0.45em" } : { marginBottom: "0.35em" }}>
              {row.words.map((w, i) => <Word key={i} css={{ ...enter(ease(frame - w.start, 0.22, fps), { y: 22 }), fontWeight: weight(style, 600), letterSpacing: track(style, -0.045), ...shared }}>{w.text}</Word>)}
            </Line>
          );
        }
        const size = fit(style, row.words, 1.25, 0.62);
        // The cursor is already on its way, and lets go as the word is said.
        const said = row.words[0].start;
        const grab = said - 0.24 * fps;
        const move = ease(frame - (grab - 0.4 * fps), 0.4, fps, Easing.inOut(Easing.cubic));
        const drag = ease(frame - grab, 0.36, fps, Easing.inOut(Easing.quad));
        const pull = ease(frame - said - 0.55 * fps, 0.4, fps, backOut(1.6));
        const at = drag > 0 ? [drag * 100, drag * 100] : [mix(100, 0, move), mix(260, 0, move)];
        const corner = (x: "left" | "right", y: "top" | "bottom") => <i key={x + y} style={{ position: "absolute", [x]: "-0.11em", [y]: "-0.11em", width: "0.2em", height: "0.2em", boxSizing: "border-box", background: "#FFFFFF", border: `4px solid ${blue}`, borderRadius: 4 }} />;
        return (
          <div key={r} style={{ position: "relative", padding: "0.1em 0.2em 0.16em", fontSize: size, transformOrigin: rtl ? "100% 0" : "0 0", transform: `scale(${mix(1, 1.15, pull).toFixed(3)})` }}>
            <Line args={args} size={size}>
              {row.words.map((w, i) => <Word key={i} css={{ opacity: (w.gate ?? 1) * mix(0.34, 1, ease(frame - w.start, 0.16, fps)), fontWeight: weight(style, 800), letterSpacing: track(style, -0.05), ...shared }}>{w.text}</Word>)}
            </Line>
            {drag > 0 && (
              <div style={{ position: "absolute", left: 0, top: 0, width: `${(drag * 100).toFixed(1)}%`, height: `${(drag * 100).toFixed(1)}%`, boxSizing: "border-box", border: `5px solid ${blue}`, background: tint(blue, 20 * (1 - ease(frame - said - 0.12 * fps, 0.25, fps)), "transparent") }}>
                {corner("left", "top")}{corner("right", "top")}{corner("left", "bottom")}{corner("right", "bottom")}
              </div>
            )}
            <svg viewBox="0 0 40 40" style={{ position: "absolute", left: `${at[0].toFixed(1)}%`, top: `${at[1].toFixed(1)}%`, width: "0.7em", height: "0.7em", margin: "-4px 0 0 -4px", filter: "drop-shadow(0 8px 10px rgba(0,0,0,0.4))" }}>
              <path d="M3 3 L35 15 L20 20 L14 35 Z" fill={blue} stroke="#FFFFFF" strokeWidth={3} strokeLinejoin="round" />
            </svg>
          </div>
        );
      })}
    </Stack>
  );
};

// --- words on one line ------------------------------------------------------

/** One wrapping line where the key word (or every word that isn't filler) looks different. */
function inline(look: (args: BlockRenderArgs, w: BlockWord, isKey: boolean) => CSS, em: number, every = false) {
  return (args: BlockRenderArgs) => {
    const [first, last] = keyRun(args.words);
    return (
      <Line args={args} size={fit(args.style, args.words, 1, em)} css={{ rowGap: "0.12em", ...(args.style.verticalStack ? { flexDirection: "column", alignItems: "center" } : {}) }}>
        {args.words.map((w, i) => <Word key={i} css={look(args, w, (i >= first && i <= last) || (every && !isFiller(w.text)))}>{w.text}</Word>)}
      </Line>
    );
  };
}

const twoFonts = inline(({ style, frame, fps }, w, isKey) => {
  const t = frame - w.start;
  const shared: CSS = { textTransform: caps(style, false), textShadow: "0 2px 26px rgba(0,0,0,0.6)" };
  return isKey
    ? { ...enter(ease(t, 0.16, fps), { scale: 1.45 }), fontWeight: weight(style, 700), letterSpacing: track(style, -0.045), color: style.highlightColor, ...shared }
    : { ...enter(ease(t, 0.16, fps), { y: 26 }), fontFamily: SERIF, fontStyle: "italic", fontSize: "1.12em", letterSpacing: track(style, -0.02), color: style.fontColor, ...shared };
}, 0.62, true);

const markerPen = inline(({ style, frame, fps }, w, isKey) => {
  const t = frame - w.start;
  const p = ease(t, 0.26, fps, backOut(2.2));
  return isKey
    ? { ...enter(p, { scale: 1.9 }, `rotate(${mix(-13, -3, p).toFixed(1)}deg)`), fontFamily: getFontStack("Permanent Marker"), fontSize: "1.24em", letterSpacing: track(style, 0), textTransform: caps(style, true), color: style.highlightColor, textShadow: SHADOW }
    : { ...enter(p, { y: 34, scale: 0.6 }), fontWeight: weight(style, 300), letterSpacing: track(style, -0.04), textTransform: caps(style, false), color: style.fontColor, textShadow: SHADOW };
}, 0.9);

const orangeKey = inline(({ style, frame, fps }, w, isKey) => {
  const t = frame - w.start;
  return {
    ...(isKey ? enter(ease(t, 0.24, fps, backOut(2.2)), { y: 18, scale: 0.86 }) : enter(ease(t, 0.18, fps), { y: 14 })),
    fontWeight: weight(style, 800), letterSpacing: track(style, -0.025), textTransform: caps(style, false), color: isKey ? style.highlightColor : style.fontColor, textShadow: "0 6px 26px rgba(0,0,0,0.9)",
  };
}, 0.68);

/** Two left-aligned lines, the second one gold. */
const boneGold = (args: BlockRenderArgs) => {
  const { style, words, frame, fps } = args;
  const perLine = style.verticalStack ? 1 : Math.max(2, Math.ceil(words.length / 2));
  const lines = Array.from({ length: Math.ceil(words.length / perLine) }, (_, l) => words.slice(l * perLine, (l + 1) * perLine));
  return (
    <Stack css={{ alignItems: "flex-start" }}>
      {lines.map((line, l) => (
        <Line key={l} args={args} size={style.fontSize} css={{ justifyContent: "flex-start", lineHeight: 1.08 }}>
          {line.map((w, i) => <Word key={i} css={{ ...enter(ease(frame - w.start, 0.22, fps, backOut(2.2)), { y: 26, scale: 0.92 }), fontWeight: weight(style, 900), letterSpacing: track(style, -0.045), textTransform: caps(style, false), color: l % 2 || w.highlight ? style.highlightColor : style.fontColor, textShadow: SHADOW }}>{w.text}</Word>)}
        </Line>
      ))}
    </Stack>
  );
};

/** Small words spread from edge to edge, two or three to a row. */
const wordGrid = (args: BlockRenderArgs) => {
  const { style, words, frame, fps, compact } = args;
  const rows: BlockWord[][] = [];
  for (let i = 0; i < words.length; ) {
    const n = style.verticalStack ? 1 : rows.length % 2 ? 2 : 3;
    rows.push(words.slice(i, i + n));
    i += n;
  }
  return (
    <Stack css={{ alignItems: "stretch", gap: "1.6em", width: compact ? "9em" : "18em", maxWidth: "100%", fontSize: style.fontSize }}>
      {rows.map((row, r) => (
        <Line key={r} args={args} size={style.fontSize} css={{ justifyContent: row.length > 1 ? "space-between" : "center" }}>
          {row.map((w, i) => {
            const t = frame - w.start;
            const rest = w.past && !w.highlight ? mix(1, 0.72, ease(frame - w.end, 0.4, fps, Easing.linear)) : 1;
            const p = ease(t, 0.3, fps, Easing.out(Easing.quad));
            return <Word key={i} css={{ opacity: p * rest, filter: blur(6 * (1 - p)), fontWeight: weight(style, 640), letterSpacing: track(style, 0.01), textTransform: caps(style, true), color: w.active || w.highlight ? style.highlightColor : style.fontColor, textShadow: "0 2px 14px rgba(20,12,4,0.5)" }}>{w.text}</Word>;
          })}
        </Line>
      ))}
    </Stack>
  );
};

/** The caption sits on a big wheel that clicks round to each word as it is said. */
const wordWheel = (args: BlockRenderArgs) => {
  const { style, words, frame, fps, rtl } = args;
  const size = fit(style, words, 1.6, 0.68);
  const side = rtl ? "right" : "left";
  const dir = rtl ? -1 : 1;
  let current = 0;
  words.forEach((w, i) => { if (i && frame >= w.start - 0.1 * fps) current = i; });
  const turn = current ? ease(frame - (words[current].start - 0.1 * fps), 0.22, fps, backOut(1.5)) : 1;
  const at = current - 1 + turn;
  const nudge = current ? Math.sin(Math.PI * ease(frame - (words[current].start - 0.08 * fps), 0.19, fps, Easing.linear)) * 0.1 : 0;
  const look = (values: number[], d: number) => {
    const i = Math.min(Math.floor(d), values.length - 2);
    return mix(values[i], values[i + 1], Math.min(1, d - i));
  };
  const longest = Math.max(...words.map((w) => Array.from(w.text).length));
  return (
    <div style={{ position: "relative", width: `${(1.15 + longest * 0.6).toFixed(2)}em`, height: "4.4em", fontFamily: args.fontStack, fontSize: size, lineHeight: 1 }}>
      <svg viewBox="0 0 150 108" style={{ position: "absolute", [side]: `${nudge.toFixed(3)}em`, top: "calc(50% - 0.3em)", width: "0.84em", height: "0.6em", transform: rtl ? "scaleX(-1)" : undefined }}>
        <path d="M12 54 H132 M88 12 L134 54 L88 96" fill="none" stroke={style.highlightColor} strokeWidth={17} strokeLinecap="round" strokeLinejoin="round" />
      </svg>
      {words.map((w, i) => {
        const d = Math.min(4, Math.abs(i - at));
        return (
          <div key={i} style={{ position: "absolute", [side]: "1.08em", top: "calc(50% - 0.5em)", whiteSpace: "nowrap", transformOrigin: rtl ? "calc(100% + 6.4em) 50%" : "-6.4em 50%", transform: `rotate(${((i - at) * 12.5 * dir).toFixed(2)}deg)`, opacity: look([1, 0.42, 0.24, 0.1, 0], d) * (w.gate ?? 1), filter: blur(look([0, 4, 9, 14, 18], d)) }}>
            <Word css={{ transformOrigin: `${side} center`, transform: `scale(${mix(1, 0.86, Math.min(1, d)).toFixed(3)})`, fontWeight: weight(style, 780), letterSpacing: track(style, -0.05), textTransform: caps(style, false), color: w.highlight ? style.highlightColor : style.fontColor, textShadow: SHADOW }}>{w.text}</Word>
          </div>
        );
      })}
    </div>
  );
};

// --- boxes ------------------------------------------------------------------

/** One message bubble per caption, sides alternating, the one before pushed up. */
const chatBubble = (args: BlockRenderArgs) => {
  const { style, frame, fps, index = 0, previous } = args;
  const size = style.fontSize;
  const mine = index % 2 === 1;
  const shift = Math.round(size * 0.5);
  const colors = (own: boolean) => (own ? { bg: style.highlightColor, ink: "#FFFFFF" } : { bg: style.bgColor, ink: style.fontColor });
  const tail = (own: boolean) => (
    <svg viewBox="0 0 46 46" style={{ position: "absolute", bottom: 0, [own ? "right" : "left"]: "-0.18em", width: "0.7em", height: "0.7em", transform: own ? "scaleX(-1)" : undefined }}>
      <path d="M14 0 C14 24 10 38 0 45 C18 47 34 42 46 30 Z" fill={colors(own).bg} />
    </svg>
  );
  const type: CSS = { fontWeight: weight(style, 640), letterSpacing: track(style, -0.035), textTransform: caps(style, false) };
  const pop = ease(frame + 1, 0.28, fps, backOut(1.7));
  const up = ease(frame, 0.34, fps, quartOut);
  return (
    <div style={{ position: "relative", transform: `translateX(${mine ? shift : -shift}px)` }}>
      {previous && (
        <div style={{ position: "absolute", bottom: "100%", [mine ? "left" : "right"]: -2 * shift, marginBottom: Math.round(size * 0.35), padding: `${px(size * 0.36)} ${px(size * 0.7)}`, borderRadius: size * 0.88, whiteSpace: "nowrap", background: colors(!mine).bg, color: colors(!mine).ink, fontFamily: args.fontStack, fontSize: size, lineHeight: 1.15, transform: `translateY(${((1 - up) * size * 2.2).toFixed(1)}px)`, ...type }}>
          {previous}
          {tail(!mine)}
        </div>
      )}
      <div style={{ position: "relative", fontSize: size, transformOrigin: mine ? "100% 100%" : "0 100%", transform: `scale(${mix(0.5, 1, pop).toFixed(3)})` }}>
        <GrowingBox
          args={args} pad={[size * 0.7, size * 0.36]} seconds={0.2} css={{ color: colors(mine).ink, ...type }}
          box={{ background: colors(mine).bg, borderRadius: size * 0.88, boxShadow: "0 16px 26px rgba(10,8,30,0.32)" }}
          renderWord={(w) => <Word css={{ transform: enter(ease(frame - w.start, 0.18, fps), { y: 16 }).transform }}>{w.text}</Word>}
        />
        {/* the far side gets its tail once the bubble has grown that far */}
        {(mine === !!args.rtl || frame >= args.words[args.words.length - 1].start + 0.2 * fps) && tail(mine)}
      </div>
    </div>
  );
};

/** A white card that widens word by word; a highlighter sweeps behind the key word. */
const growingPill = (args: BlockRenderArgs) => {
  const { style, words, frame, fps } = args;
  const size = style.fontSize;
  const [first, last] = keyRun(words);
  return (
    <GrowingBox
      args={args} pad={[size * 0.5, size * 0.3]} seconds={0.22}
      css={{ color: style.fontColor, fontWeight: weight(style, 800), letterSpacing: track(style, -0.02), textTransform: caps(style, false) }}
      box={{ background: style.bgColor, borderRadius: size * 0.42, boxShadow: "0 20px 44px rgba(1,6,20,0.45), 0 8px 18px rgba(1,6,20,0.35)" }}
      renderWord={(w, i) => (
        <>
          {i >= first && i <= last && <span style={{ position: "absolute", inset: "-0.03em -0.14em", borderRadius: size * 0.22, background: style.highlightColor, transformOrigin: args.rtl ? "right" : "left", transform: `scaleX(${ease(frame - w.start, 0.24, fps, quartOut).toFixed(3)})` }} />}
          <Word css={{ position: "relative", transform: enter(ease(frame - w.start, 0.18, fps), { y: 12 }).transform }}>{w.text}</Word>
        </>
      )}
    />
  );
};

/** Cream words on a black strip that lengthens with each one, the key word in red. */
const inkStrip = (args: BlockRenderArgs) => {
  const { style, words, frame, fps } = args;
  const size = style.fontSize;
  const [first, last] = keyRun(words);
  return (
    <GrowingBox
      args={args} pad={[size * 0.42, size * 0.22]} seconds={0.08}
      css={{ fontWeight: weight(style, 800), letterSpacing: track(style, -0.01), textTransform: caps(style, false) }}
      box={{ background: style.bgColor, borderRadius: 4 }}
      renderWord={(w, i) => <Word css={{ color: i >= first && i <= last ? style.highlightColor : style.fontColor, transform: enter(ease(frame - w.start, 0.16, fps), { y: 16 }).transform }}>{w.text}</Word>}
    />
  );
};

/** A mint card: words darken as they are said, the key word gets a dark badge. */
const mintCard = (args: BlockRenderArgs) => {
  const { style, words, frame, fps } = args;
  const size = style.fontSize;
  const [first, last] = keyRun(words);
  const p = ease(frame + 1, 0.22, fps, backOut(1.4));
  return (
    <div style={{ ...enter(p, { y: 56, scale: 0.94 }), padding: "0.25em 0.5em", fontSize: size, borderRadius: size * 0.58, background: style.bgColor, boxShadow: "0 18px 36px rgba(0,0,0,0.34)" }}>
      <Line args={args} size={size} css={{ rowGap: "0.12em", maxWidth: style.verticalStack ? "min-content" : "13em" }}>
        {words.map((w, i) => {
          const t = frame - w.start;
          const said = t >= 0;
          const isKey = i >= first && i <= last;
          return <Word key={i} css={{ opacity: w.gate, lineHeight: 1.24, padding: isKey ? "0 0.28em" : 0, borderRadius: "0.27em", fontWeight: weight(style, 800), letterSpacing: track(style, -0.02), textTransform: caps(style, false), color: !said ? tint(style.fontColor, 55, style.bgColor) : isKey ? style.highlightColor : style.fontColor, background: said && isKey ? style.fontColor : "transparent", transform: !said ? undefined : isKey ? `scale(${mix(0.84, 1, ease(t, 0.26, fps, backOut(2.6))).toFixed(3)})` : `translateY(${px(9 * (1 - ease(t, 0.16, fps)))})` }}>{w.text}</Word>;
        })}
      </Line>
    </div>
  );
};

/** Dark pills for the sentence, one oversized warm pill for the key word. */
const warmPills = (args: BlockRenderArgs) => {
  const { style, frame, fps } = args;
  const ink = style.bgColor;
  return (
    <Stack css={{ gap: Math.round(style.fontSize * 0.24) }}>
      {rowsOf(args).map((row, r) => {
        const hot = row.role === "big";
        const size = hot ? fit(style, row.words, 1.8, 0.68) : style.fontSize;
        const t = frame - row.words[0].start;
        const p = hot ? ease(t, 0.28, fps, backOut(1.8)) : ease(t, 0.24, fps);
        return (
          <div key={r} style={{ ...enter(p, hot ? { y: 42, scale: 0.84 } : { y: 34, scale: 0.95 }), fontSize: size, padding: hot ? "0.2em 0.55em 0.26em" : "0.36em 0.8em 0.42em", borderRadius: size, background: hot ? `linear-gradient(115deg, ${style.highlightColor}, ${tint(style.highlightColor, 35, "#FF6A4D")})` : ink, boxShadow: "0 16px 44px rgba(26,15,4,0.34)" }}>
            <Line args={args} size={size}>
              {row.words.map((w, i) => <Word key={i} css={{ opacity: hot ? 1 : mix(0.45, 1, ease(frame - w.start, 0.12, fps)) * (w.gate ?? 1), fontWeight: weight(style, 600), letterSpacing: track(style, -0.035), textTransform: caps(style, hot), color: hot ? ink : style.fontColor }}>{w.text}</Word>)}
            </Line>
          </div>
        );
      })}
    </Stack>
  );
};

/** Only the word being said, cut hard. Every word holds the same spot, so nothing re-lays out. */
function oneAtATime(render: (args: BlockRenderArgs, w: BlockWord, size: number, t: number) => React.ReactNode, ratio: number, em: number) {
  return (args: BlockRenderArgs) => {
    const { words, frame, fontStack } = args;
    let current = 0;
    words.forEach((w, i) => { if (frame >= w.start) current = i; });
    return (
      <div style={{ display: "grid", justifyItems: "center", alignItems: "center", fontFamily: fontStack, lineHeight: 1 }}>
        {words.map((w, i) => {
          const size = fit(args.style, [w], ratio, em);
          return <div key={i} dir="auto" style={{ gridArea: "1 / 1", position: "relative", whiteSpace: "nowrap", fontSize: size, visibility: i === current ? "visible" : "hidden" }}>{render(args, w, size, i === current ? frame - w.start : 1e6)}</div>;
        })}
      </div>
    );
  };
}

const redWordBox = oneAtATime(({ style, fps }, w, _size, t) => (
  <Word css={{ background: style.bgColor, color: style.fontColor, borderRadius: "0.1em", padding: "0.12em 0.3em", fontWeight: weight(style, 700), letterSpacing: track(style, -0.035), textTransform: caps(style, false), transform: `scale(${mix(0.86, 1, ease(t, 0.12, fps)).toFixed(3)})` }}>{w.text}</Word>
), 1, 0.64);

const ECHOES = 6;
const echoBox = oneAtATime(({ style, fps }, w, size, t) => {
  const box: CSS = { padding: "0.02em 0.22em 0.04em", lineHeight: 1.12, background: style.bgColor, color: style.fontColor, boxShadow: `0 0 0 ${Math.max(2, Math.round(size * 0.025))}px ${style.fontColor}`, fontWeight: weight(style, 800), letterSpacing: track(style, -0.05), textTransform: caps(style, false) };
  const fly = ease(t + 1, 0.2, fps, quartOut);
  const shut = 0.38 * fps;
  const bump = Math.sin(Math.PI * ease(t - shut - 0.14 * fps, 0.24, fps, Easing.linear)) * 0.07;
  return (
    <div style={{ position: "relative", transform: `scale(${(1 + bump).toFixed(3)})` }}>
      {Array.from({ length: ECHOES + 1 }, (_, k) => {
        const behind = ECHOES - k;
        const steps = mix(ECHOES + 5, behind, fly) * (behind ? 1 - ease(t - shut - k * 0.012 * fps, 0.16, fps, Easing.in(Easing.cubic)) : 1);
        if (behind && t > shut + 0.24 * fps) return null;
        return <div key={k} aria-hidden={behind > 0} style={{ ...(behind ? { position: "absolute", left: 0, top: 0 } : { position: "relative" }), transform: `translate(${px(-steps * size * 0.16)}, ${px(-steps * size * 0.125)}) skewX(-10deg)`, ...box }}>{w.text}</div>;
      })}
    </div>
  );
}, 1.9, 0.8);

/** Uneven letters on one hand-cut shape that twitches eight times a second. */
const paperCutout = (args: BlockRenderArgs) => {
  const { style, words, frame, fps, rtl } = args;
  const step = Math.floor((frame / fps) * 8);
  const size = fit(style, words, 1.25, 0.62);
  const [first, last] = keyRun(words);
  // The shape: copies of the letters all the way round, each a little further or
  // nearer than it should be, so the edge looks cut with scissors.
  const edge = Array.from({ length: 14 }, (_, k) => {
    const a = (k / 14) * Math.PI * 2;
    const r = size * (0.15 + random(`cut:${k}:${step % 3}`) * 0.05);
    return `${px(Math.cos(a) * r)} ${px(Math.sin(a) * r)} 0 ${style.bgColor}`;
  }).join(", ");
  const layer = (back: boolean) => (
    <Line args={args} size={size} css={{ maxWidth: style.verticalStack ? "min-content" : "7em", lineHeight: 0.98, ...(back ? { filter: `drop-shadow(${px(size * 0.05)} ${px(size * 0.1)} 0 rgba(0,0,0,0.28))` } : { position: "absolute", inset: 0 }) }}>
      {words.map((w, i) => {
        const t = frame - w.start;
        // three hard steps instead of a smooth landing, like stop motion
        const p = t < 0 ? 0 : Math.min(1, (Math.floor((t / (0.2 * fps)) * 3) + 1) / 3);
        const lean = i % 2 ? 1 : -1;
        return (
          <Word key={i} css={{ opacity: t < 0 ? 0 : 1, transform: `scale(${mix(1.5, 1, p).toFixed(3)}) rotate(${(mix(9, 1.7, p) * lean * (rtl ? -1 : 1)).toFixed(1)}deg)`, fontWeight: weight(style, 400), letterSpacing: track(style, -0.02), textTransform: caps(style, false), whiteSpace: "pre", color: back ? style.bgColor : i >= first && i <= last ? style.highlightColor : style.fontColor, textShadow: back ? edge : undefined }}>
            {letters(w.text).map((c, k) => {
              const r = (what: string) => random(`${w.text}:${k}:${what}`) * 2 - 1;
              return <span key={k} style={{ display: "inline-block", transform: `translateY(${(r("y") * 0.04).toFixed(3)}em) rotate(${(r("r") * 4.5).toFixed(1)}deg) scale(${(1 + r("s") * 0.06).toFixed(3)})` }}>{c}</span>;
            })}
          </Word>
        );
      })}
    </Line>
  );
  return (
    <div style={{ position: "relative", padding: `${px(size * 0.2)} ${px(size * 0.25)}`, transform: `translate(${[0, 3, -2, 1][step % 4]}px, ${[0, -2, 2, 1][step % 4]}px) rotate(${[-3, -2.4, -3.4, -2.7][step % 4]}deg)` }}>
      <div style={{ position: "relative" }}>{layer(true)}{layer(false)}</div>
    </div>
  );
};

/** Torn left and right ends, always the same for the same strip. */
function torn(seed: string): string {
  const right: string[] = [];
  const left: string[] = [];
  for (let k = 0; k <= 9; k++) {
    const y = ((k / 9) * 100).toFixed(1);
    right.push(`calc(100% - ${px(random(`${seed}r${k}`) * 15)}) ${y}%`);
    left.unshift(`${px(random(`${seed}l${k}`) * 15)} ${y}%`);
  }
  return `polygon(${right.concat(left).join(",")})`;
}

/** Tilted torn strips slapped on one after the other, which drop off at the end. */
const tapedLabels = (args: BlockRenderArgs) => {
  const { style, words, frame, fps, durationFrames } = args;
  const exit = 0.24 * fps;
  // only when nobody is speaking any more: never take a word away while it is said
  const drops = durationFrames - words[words.length - 1].end >= exit;
  return (
    <Stack>
      {rowsOf(args).map((row, r) => {
        const tone = row.role === "big" ? { background: style.highlightColor, color: "#FFF6E6" } : r === 0 ? { background: style.bgColor, color: style.fontColor } : { background: style.fontColor, color: style.bgColor };
        const size = fit(style, row.words, row.role === "big" ? 1.9 : 1.15, 0.46);
        const tilt = row.role === "big" ? -3 : r ? 3 : -5;
        const t = frame - row.words[0].start;
        const p = ease(t, 0.15, fps, Easing.in(Easing.cubic));
        const out = drops ? ease(frame - (durationFrames - exit), 0.24, fps, Easing.in(Easing.cubic)) : 0;
        return (
          <div key={r} style={{ position: "relative", zIndex: r + 1, marginTop: r ? "-0.02em" : 0, opacity: t < 0 ? 0 : 1 - Math.max(0, out - 0.75) * 4, transform: `translateY(${px(out * (260 + r * 60))}) rotate(${(mix(tilt * -1.4, tilt, p) + out * (r % 2 ? 16 : -14)).toFixed(2)}deg) scale(${mix(1.26, 1, p).toFixed(3)})`, filter: "drop-shadow(0 14px 16px rgba(0,0,0,0.45))" }}>
            <GrowingBox
              args={args} words={row.words} size={size} pad={[size * 0.3, size * 0.08]} seconds={0.1}
              css={{ color: tone.color, lineHeight: args.rtl ? 1.4 : 1, fontWeight: weight(style, 700), letterSpacing: track(style, -0.01), textTransform: caps(style, true) }}
              box={{ background: tone.background, clipPath: torn(`${row.words[0].text}${r}`) }}
              renderWord={(w) => <Word css={{}}>{w.text}</Word>}
            />
          </div>
        );
      })}
    </Stack>
  );
};

// --- the list ---------------------------------------------------------------

type LibraryTemplate = Omit<CaptionTemplate, "category" | "renderWord">;

/**
 * `defaults` are font, size, text colour and highlight. `box` is for styles that
 * always draw one: it turns the panel's Background box into a colour choice and
 * keeps the shared box from being drawn behind it.
 */
function style(
  id: string, label: string, renderBlock: NonNullable<CaptionTemplate["renderBlock"]>,
  [maxWords, maxChars]: [number, number],
  [fontFamily, fontSize, fontColor, highlightColor]: [string, number, string, string],
  box?: string,
): LibraryTemplate {
  return {
    id, label, renderBlock, ownWordMotion: true,
    grouping: { maxWords, maxChars },
    containerStyle: box ? () => ({}) : undefined,
    defaultStyle: { captionAnimation: "none", emojiAnimation: "pop-in", fontFamily, fontSize, fontColor, highlightColor, ...(box ? { bgColor: box } : {}) },
  };
}

export const LIBRARY_TEMPLATES: LibraryTemplate[] = [
  style("amber-glow", "Amber Glow", amberGlow, [4, 24], ["Inter", 80, "#FFFFFF", "#FF8A1F"]),
  style("blue-rise", "Blue Rise", blueRise, [4, 24], ["Inter", 88, "#FFFFFF", "#1C8FFC"]),
  style("letter-wave", "Letter Wave", letterWave, [5, 26], ["Inter", 80, "#FFFFFF", "#1C8FFC"]),
  style("slide-stack", "Slide Stack", slideStack, [5, 26], ["Inter", 80, "#FFFFFF", "#FFFFFF"]),
  style("letter-blur", "Letter Blur", letterBlur, [4, 24], ["Inter", 84, "#FFFFFF", "#E8152E"]),
  style("gold-hero", "Gold Hero", goldHero, [4, 24], ["Inter", 88, "#FFFFFF", "#FC9502"]),
  style("mixed-type", "Mixed Type", mixedType, [5, 28], ["Inter", 58, "#FFFFFF", "#FFCD30"]),
  style("script-blend", "Script Blend", scriptBlend, [4, 24], ["Inter", 80, "#FFFFFF", "#FFFFFF"]),
  style("scribble-circle", "Scribble Circle", scribbleCircle, [4, 22], ["Inter", 88, "#FFFFFF", "#FFE14D"]),
  style("reflection", "Reflection", reflection, [4, 22], ["Poppins", 84, "#FFFDF6", "#8FE0FF"]),
  style("selection-box", "Selection Box", selectionBox, [5, 24], ["Inter", 84, "#FFFFFF", "#2F7BFF"]),
  style("two-fonts", "Two Fonts", twoFonts, [4, 24], ["Inter", 80, "#FFFFFF", "#FFFFFF"]),
  style("marker-pen", "Marker Pen", markerPen, [4, 22], ["Inter", 74, "#FFFFFF", "#FF7A1A"]),
  style("orange-key", "Orange Key", orangeKey, [5, 28], ["Poppins", 62, "#FFF6EC", "#FF7A2B"]),
  style("bone-gold", "Bone & Gold", boneGold, [6, 30], ["Inter", 76, "#FFF4DD", "#FFD08A"]),
  { ...style("word-grid", "Word Grid", wordGrid, [10, 54], ["Inter", 46, "#F7F3EA", "#FFFFFF"]), grouping: { maxWords: 10, maxChars: 54, maxDurationMs: 5000 } },
  { ...style("word-wheel", "Word Wheel", wordWheel, [6, 34], ["Inter", 88, "#FFFFFF", "#FF8A3C"]), grouping: { maxWords: 6, maxChars: 34, maxDurationMs: 3500 } },
  style("chat-bubble", "Chat Bubble", chatBubble, [4, 20], ["Inter", 62, "#15141F", "#5A54F4"], "#FFFFFF"),
  style("growing-pill", "Growing Pill", growingPill, [4, 24], ["Poppins", 56, "#10151F", "#FFBE2E"], "#FDFDFB"),
  style("ink-strip", "Ink Strip", inkStrip, [5, 26], ["Poppins", 56, "#F7E7C0", "#FF5650"], "#120F0E"),
  style("mint-card", "Mint Card", mintCard, [6, 32], ["Poppins", 56, "#0C0F07", "#D3F528"], "#E2FAE6"),
  style("warm-pills", "Warm Pills", warmPills, [5, 28], ["Inter", 56, "#FBF3E6", "#FFD06E"], "#0B2E33"),
  style("red-word-box", "Red Word Box", redWordBox, [1, 14], ["Inter", 80, "#FFFFFF", "#FFFFFF"], "#E8152E"),
  style("echo-box", "Echo Box", echoBox, [1, 14], ["Poppins", 88, "#1A0613", "#FF63C1"], "#FF63C1"),
  style("paper-cutout", "Paper Cutout", paperCutout, [4, 20], ["Bowlby One", 88, "#F5EAD0", "#F5EAD0"], "#1D1A17"),
  style("taped-labels", "Taped Labels", tapedLabels, [5, 26], ["Barlow Condensed", 92, "#F1EADB", "#E2332A"], "#141312"),
];
