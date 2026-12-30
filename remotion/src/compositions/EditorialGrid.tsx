import React from "react";
import { AbsoluteFill, Sequence, useCurrentFrame, useVideoConfig } from "remotion";
import { Audio, Video } from "@remotion/media";
import type { EditingLook, FramingConfig, StyleMoment } from "../lib/types";
import { placedClips } from "../lib/edl";
import { PREMOUNT_FRAMES, useNearPlayhead } from "../lib/nearPlayhead";
import { isRTL } from "../lib/rtl";
import {
  CAP, CAP_TOP, FRAME, STAGE_H, STAGE_W, backOut, clamp, cueTime, expoOut, fitLine, hasWidths, inOut, isStacked, listAbove,
  letterWidth, lineWidth, mix, mixShot, momentAt, placeMoments, ramp, rawShot, shotBox, shotFor, smooth, type PlacedMoment,
} from "../lib/editingStyle";

/**
 * The "Editorial Grid" editing style: the speaker, cut out of their room, in a
 * warm dark set ruled with a 72 px grid, with big words behind their head and
 * cards above it. Lime means it works; red only shows once something went wrong.
 *
 * The look follows the Editorial Grid theme of AI Video Library
 * (github.com/Aaryan6/ai-video-library), MIT License, Copyright (c) 2026
 * Aaryan6. See THIRD_PARTY_NOTICES.md. Redrawn here with frame arithmetic, so
 * the preview and the export draw the same picture for the same frame.
 */

const LIME = "#9bff00";
const RED = "#ff3342";
const INK = "#141004";
const ANTON = "'Anton', 'Noto Sans Arabic', Impact, sans-serif";
const TIGHT = "'Inter Tight', 'Inter', 'Noto Sans Arabic', Arial, sans-serif";

type Box = { x: number; y: number; w: number; h: number };
type Tone = "white" | "lime" | "red";
interface SceneProps { m: StyleMoment; cues: number[]; t: number; dur: number; aspect: number }

const at = (b: Box): React.CSSProperties => ({ position: "absolute", left: b.x, top: b.y, width: b.w, height: b.h });
const upper = (s?: string) => (s ?? "").trim().toLocaleUpperCase();
/** 1 while the moment is on, falling to 0 over its last 0.18 s. */
const leaving = (t: number, dur: number) => clamp((dur - t) / 0.18);

const GRADIENT: Record<Tone, string> = {
  white: "linear-gradient(180deg, #fff 21%, #fbf7f2 52%, #d9d0c7 78%)",
  lime: "linear-gradient(180deg, #a6ff14 21%, #8cf000 78%)",
  red: "linear-gradient(180deg, #ff4a56 21%, #e81f31 78%)",
};
const GLOW: Record<Tone, string> = { white: "255,238,220,.20", lime: "140,240,0,.5", red: "255,40,56,.5" };

/** Capitals that rise letter by letter from behind their own baseline and fill a box. */
const Word: React.FC<{
  text: string; box: Box; at: number; t: number; dur: number; tone?: Tone; align?: "left" | "center" | "right"; stay?: boolean;
}> = ({ text, box, at: start, t, dur, tone = "white", align = "center", stay }) => {
  const s = upper(text);
  if (!s || t < start) return null;
  const known = hasWidths(s);
  const f = fitLine(s, box, align);
  const size = f.h / CAP;
  const pad = Math.round(size * 0.075);
  const ink: React.CSSProperties = {
    display: "block", whiteSpace: "pre", fontFamily: ANTON, fontWeight: 400, lineHeight: 1.505, color: "transparent",
    backgroundImage: GRADIENT[tone], WebkitBackgroundClip: "text", backgroundClip: "text",
  };
  const out = stay ? 0 : ramp(t, dur - 0.18, 0.18, (x) => x * x);
  let x = 0;
  return (
    <div style={{ ...at(f), filter: `drop-shadow(0 0 24px rgba(${GLOW[tone]}))` }}>
      <div style={{ position: "absolute", inset: 0, clipPath: known ? `inset(-${pad}px -14px)` : undefined }}>
        {known ? (
          [...s].map((g, i) => {
            const left = x;
            x += letterWidth(g) * size * f.stretch;
            const y = (1 - ramp(t, start + i * 0.017, 0.52)) * f.h * 1.24 - out * f.h * 1.24;
            return (
              <span
                key={i}
                style={{
                  ...ink, position: "absolute", left: 0, top: 0, fontSize: size, transformOrigin: "0 0",
                  transform: `translate(${left}px, ${y - CAP_TOP * size}px) scaleX(${f.stretch})`,
                }}
              >
                {g}
              </span>
            );
          })
        ) : (
          // Joined scripts can't be split into letters, and their widths aren't known.
          <span
            dir="auto"
            style={{ ...ink, fontSize: size * 0.8, textAlign: align, lineHeight: 1.3, opacity: ramp(t, start, 0.3) * (1 - out) }}
          >
            {s}
          </span>
        )}
      </div>
    </div>
  );
};

/** Text that shrinks to its box. Counts letters: measuring would differ between machines. */
const Fit: React.FC<{ text: string; width: number; size: number; font?: "tight" | "anton"; style?: React.CSSProperties }> = ({
  text, width, size, font = "tight", style,
}) => {
  const natural = font === "anton" ? lineWidth(text, size * CAP) : text.length * size * 0.51;
  return (
    <div
      dir={isRTL(text) ? "rtl" : undefined}
      style={{
        fontFamily: font === "anton" ? ANTON : TIGHT, fontWeight: font === "anton" ? 400 : 800, whiteSpace: "nowrap", lineHeight: 1.16,
        letterSpacing: font === "anton" ? "-.004em" : "-.02em", fontSize: size * Math.min(1, width / Math.max(1, natural)), ...style,
      }}
    >
      {text}
    </div>
  );
};

/** Dark glass card. `bad` from 0 to 1 turns it red. */
const Glass: React.FC<React.PropsWithChildren<{ box: Box; bad?: number; radius?: number; style?: React.CSSProperties }>> = ({
  box, bad = 0, radius = 36, style, children,
}) => (
  <div style={{ ...at(box), borderRadius: radius, overflow: "hidden", boxShadow: "0 34px 80px rgba(0,0,0,.46)", ...style }}>
    <AbsoluteFill style={{ background: "linear-gradient(118deg, rgba(74,62,52,.9), rgba(30,23,20,.94) 52%, rgba(52,42,36,.9))" }} />
    <AbsoluteFill style={{ opacity: bad, background: "linear-gradient(118deg, rgba(104,26,28,.96), rgba(48,11,13,.97) 52%, rgba(80,17,21,.96))" }} />
    <AbsoluteFill
      style={{
        borderRadius: radius, background: "linear-gradient(180deg, rgba(255,244,230,.14), transparent 50%)",
        boxShadow: `inset 0 0 0 2.6px rgba(255,${Math.round(mix(246, 92, bad))},${Math.round(mix(236, 92, bad))},${mix(0.42, 0.95, bad)})`,
      }}
    />
    {children}
  </div>
);

const Tick: React.FC<{ size: number; color?: string; draw?: number }> = ({ size, color = INK, draw = 1 }) => (
  <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke={color} strokeWidth={4} strokeLinecap="round" strokeLinejoin="round">
    <path d="m4 13 5 5L20 6" pathLength={1} strokeDasharray="1 1" strokeDashoffset={1 - draw} />
  </svg>
);
const Cross: React.FC<{ size: number; color?: string }> = ({ size, color = "#fff" }) => (
  <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke={color} strokeWidth={4} strokeLinecap="round">
    <path d="M5 5l14 14M19 5 5 19" />
  </svg>
);

/** One shake, for a card that just got blocked. */
const shake = (t: number, hit: number) => (t < hit || t > hit + 0.35 ? 0 : Math.sin((t - hit) * 55) * 12 * (1 - (t - hit) / 0.35));

// ------------------------------------------------------------- the moments
const Headline: React.FC<SceneProps> = ({ m, cues, t, dur }) => {
  const stacked = isStacked(m);
  const tone: Tone = m.tone === "bad" ? "red" : "lime";
  const accentAt = cueTime(cues, 0, 1, dur);
  return (
    <>
      <Word text={m.title ?? ""} box={{ x: 72, y: 300, w: 936, h: stacked ? 176 : 238 }} at={0.05} t={t} dur={dur} />
      {m.accent && (
        <Word
          text={m.accent}
          box={{ x: 72, y: 506, w: 936, h: 226 }}
          at={accentAt} t={t} dur={dur} tone={tone}
        />
      )}
    </>
  );
};

const List: React.FC<SceneProps> = ({ m, cues, t, dur, aspect }) => {
  const items = (m.items ?? []).slice(0, 4);
  const above = listAbove(aspect);
  const width = above ? 780 : 500;
  const first = above ? (m.title ? 470 : 310) : 640;
  const pitch = above ? Math.min(148, (930 - first) / Math.max(1, items.length)) : 148;
  const h = Math.min(124, pitch - 14);
  const on = leaving(t, dur);
  return (
    <>
      <Word text={m.title ?? ""} box={{ x: 54, y: 300, w: 972, h: above ? 140 : 200 }} at={0.05} t={t} dur={dur} />
      {items.map((item, i) => {
        const start = cueTime(cues, i, items.length, dur);
        const k = ramp(t, start, 0.5);
        const lit = ramp(t, start + 0.12, 0.25);
        return (
          <div key={i} style={{ position: "absolute", left: above ? 150 : 54, top: first + i * pitch, opacity: clamp(k * 1.4) * on, transform: `translateX(${(1 - k) * -260}px)` }}>
            <Glass box={{ x: 0, y: 0, w: width, h }} radius={30}>
              <div style={{ position: "absolute", left: 22, top: (h - 72) / 2, width: 72, height: 72, borderRadius: 20, display: "grid", placeItems: "center", background: m.tone === "bad" ? RED : LIME, transform: `scale(${backOut(lit)})` }}>
                {m.tone === "bad" ? <Cross size={40} /> : <Tick size={44} draw={lit} />}
              </div>
              <div style={{ position: "absolute", left: 118, right: 24, top: 0, bottom: 0, display: "flex", alignItems: "center" }}>
                <Fit text={item} width={width - 150} size={50} />
              </div>
            </Glass>
          </div>
        );
      })}
    </>
  );
};

const Card: React.FC<SceneProps> = ({ m, cues, t, dur }) => {
  const k = ramp(t, 0.05, 0.5);
  const turn = cueTime(cues, 0, 1, dur);
  const bad = m.tone === "bad" ? ramp(t, turn, 0.2, smooth) : 0;
  const pill = m.button || m.accent || "";
  const h = 372 - (pill ? 0 : 128) - (m.detail ? 0 : 56);
  return (
    <div style={{ position: "absolute", inset: 0, perspective: 1600, opacity: clamp(k * 1.5) * leaving(t, dur) }}>
      <Glass
        box={{ x: 90, y: 316 + (372 - h) / 2, w: 900, h }}
        bad={bad}
        style={{ transform: `translate(${shake(t, turn)}px, ${(1 - k) * 200}px) rotateX(${(1 - k) * 34}deg) rotateY(${mix(-7, 3, clamp(t / dur))}deg)` }}
      >
        <div style={{ position: "absolute", left: 52, right: 52, top: 40 }}>
          <Fit text={m.title ?? ""} width={796} size={92} />
          {m.detail && <Fit text={m.detail} width={796} size={46} style={{ fontWeight: 500, color: "rgba(255,240,226,.78)", marginTop: 8 }} />}
        </div>
        {pill && (
          <div
            style={{
              position: "absolute", left: 52, bottom: 44, height: 104, padding: "0 38px", borderRadius: 60, display: "flex", alignItems: "center", gap: 18,
              background: bad > 0.5 ? RED : LIME, color: bad > 0.5 ? "#fff" : INK, transform: `scale(${backOut(ramp(t, m.tone === "bad" ? 0.35 : turn, 0.35, (x) => x))})`, transformOrigin: "0 50%",
            }}
          >
            {bad > 0.5 ? <Cross size={46} /> : <Tick size={50} draw={ramp(t, m.tone === "bad" ? 0.45 : turn + 0.1, 0.3)} />}
            <Fit text={upper(pill)} width={640} size={62} font="anton" />
          </div>
        )}
      </Glass>
    </div>
  );
};

/** Digits roll up into place; everything else in the figure just stands there. */
const Figure: React.FC<SceneProps> = ({ m, t, dur }) => {
  const s = upper(m.value || m.title || "");
  const f = fitLine(s, { x: 72, y: 300, w: 936, h: 330 });
  const size = f.h / CAP;
  const tone: Tone = m.tone === "bad" ? "red" : "lime";
  const color = tone === "red" ? RED : LIME;
  const on = leaving(t, dur);
  const draw = ramp(t, 0.15, Math.min(1.6, dur * 0.6), inOut);
  const down = tone === "red";
  const curve = down ? "M0 60 C 300 90, 420 160, 560 330 S 860 520, 1080 560" : "M0 560 C 260 540, 420 470, 560 330 S 860 60, 1080 20";
  let x = 0;
  return (
    <div style={{ position: "absolute", inset: 0, opacity: on }}>
      <svg style={{ position: "absolute", left: 0, top: 520, overflow: "visible" }} width={1080} height={600} fill="none">
        <path d={`${curve} V 620 H 0 Z`} fill={color} opacity={0.12 * draw} />
        <path d={curve} stroke={color} strokeWidth={9} strokeLinecap="round" pathLength={1} strokeDasharray="1 1" strokeDashoffset={1 - draw} style={{ filter: `drop-shadow(0 0 16px ${color})` }} />
      </svg>
      <div style={{ ...at(f), clipPath: "inset(-14px -20px)", filter: `drop-shadow(0 0 24px rgba(${GLOW.white}))` }}>
        {[...s].map((g, i) => {
          const left = x;
          x += letterWidth(g) * size * f.stretch;
          const digit = /[0-9]/.test(g);
          // Two full turns, the later digits a little after the first ones.
          const roll = digit ? (1 - ramp(t, 0.05 + i * 0.05, 1.1, (v) => 1 - (1 - v) ** 3)) * (12 + i) : 0;
          const rows = digit ? [0, 1, 2] : [0];
          return rows.map((r) => {
            const n = digit ? (((Number(g) - Math.floor(roll) - r) % 10) + 20) % 10 : g;
            const y = digit ? (roll - Math.floor(roll) - r) * f.h * 1.24 * -1 : 0;
            return (
              <span
                key={`${i}-${r}`}
                style={{
                  position: "absolute", left: 0, top: 0, fontFamily: ANTON, fontSize: size, lineHeight: 1.505, color: "#fbf7f2", transformOrigin: "0 0", whiteSpace: "pre",
                  opacity: digit ? 1 : ramp(t, 0.1, 0.3),
                  transform: `translate(${left + (digit ? (letterWidth(g) - letterWidth(String(n))) * size * f.stretch * 0.5 : 0)}px, ${-y - CAP_TOP * size}px) scaleX(${f.stretch})`,
                }}
              >
                {n}
              </span>
            );
          });
        })}
      </div>
      {m.value && m.title && <Word text={m.title} box={{ x: 72, y: 690, w: 936, h: 120 }} at={0.35} t={t} dur={dur} tone={tone} stay />}
    </div>
  );
};

const Steps: React.FC<SceneProps> = ({ m, cues, t, dur }) => {
  const items = (m.items ?? []).slice(0, 4);
  const on = leaving(t, dur);
  const pitch = Math.min(210, 600 / Math.max(1, items.length));
  const h = Math.min(156, pitch - 34);
  return (
    <div style={{ position: "absolute", inset: 0, opacity: on }}>
      {items.map((item, i) => {
        const start = cueTime(cues, i, items.length, dur);
        const k = ramp(t, start, 0.45);
        const y = 310 + i * pitch;
        const next = i + 1 < items.length ? ramp(t, cueTime(cues, i + 1, items.length, dur) - 0.18, 0.3, smooth) : 0;
        return (
          <React.Fragment key={i}>
            <div style={{ position: "absolute", left: 90 + h / 2 - 5, top: y + h, width: 10, height: (pitch - h) * next, background: LIME, boxShadow: `0 0 20px ${LIME}` }} />
            <div style={{ position: "absolute", left: 90, top: y, opacity: clamp(k * 1.5), transform: `translateX(${(1 - k) * 220}px)` }}>
              <Glass box={{ x: 0, y: 0, w: 900, h }} radius={36}>
                <div style={{ position: "absolute", left: 0, top: 0, width: h, height: h, background: LIME, color: INK, display: "grid", placeItems: "center", fontFamily: ANTON, fontSize: h * 0.56, lineHeight: 1 }}>
                  {i + 1}
                </div>
                <div style={{ position: "absolute", left: h + 40, right: 30, top: 0, bottom: 0, display: "flex", alignItems: "center" }}>
                  <Fit text={item} width={830 - h} size={h * 0.5} />
                </div>
              </Glass>
            </div>
          </React.Fragment>
        );
      })}
    </div>
  );
};

const Compare: React.FC<SceneProps> = ({ m, cues, t, dur }) => {
  const items = (m.items ?? []).slice(0, 2);
  return (
    <div style={{ position: "absolute", inset: 0, opacity: leaving(t, dur) }}>
      {items.map((item, i) => {
        const start = cueTime(cues, i, 2, dur);
        const k = ramp(t, start, 0.5);
        const good = i === 1;
        const mark = ramp(t, start + 0.25, 0.3);
        return (
          <div key={i} style={{ position: "absolute", left: 72, top: 310 + i * 290, opacity: clamp(k * 1.5), transform: `translateX(${(1 - k) * (good ? 300 : -300)}px)` }}>
            <Glass box={{ x: 0, y: 0, w: 936, h: 250 }} bad={good ? 0 : mark}>
              <div style={{ position: "absolute", left: 40, top: 55, width: 140, height: 140, borderRadius: 40, display: "grid", placeItems: "center", background: good ? LIME : RED, transform: `scale(${backOut(mark)})` }}>
                {good ? <Tick size={88} draw={mark} /> : <Cross size={78} />}
              </div>
              <div style={{ position: "absolute", left: 220, right: 36, top: 0, bottom: 0, display: "flex", alignItems: "center" }}>
                <Fit text={upper(item)} width={670} size={112} font="anton" />
              </div>
            </Glass>
          </div>
        );
      })}
    </div>
  );
};

// Where the names sit around the head, clear of the face and the edges.
const RADAR_SPOTS = [{ x: 72, y: 540 }, { x: 610, y: 540 }, { x: 72, y: 900 }, { x: 690, y: 900 }];
const Radar: React.FC<SceneProps> = ({ m, cues, t, dur }) => {
  const items = (m.items ?? []).slice(0, 4);
  const on = leaving(t, dur);
  const grow = ramp(t, 0, 0.7);
  const angle = t * 130;
  return (
    <div style={{ position: "absolute", inset: 0, opacity: on }}>
      <div style={{ position: "absolute", left: 540 - 560, top: 860 - 560, width: 1120, height: 1120, transform: `scale(${mix(0.5, 1, grow)})`, opacity: grow }}>
        <div
          style={{
            position: "absolute", inset: 0, borderRadius: "50%",
            background: `conic-gradient(from ${angle}deg, transparent 0 74%, rgba(155,255,0,.42) 100%)`,
          }}
        />
        {[0, 1, 2, 3].map((r) => (
          <div key={r} style={{ position: "absolute", inset: r * 130, borderRadius: "50%", border: `3px solid rgba(155,255,0,${0.55 - r * 0.08})` }} />
        ))}
      </div>
      {m.title && <Word text={m.title} box={{ x: 72, y: 300, w: 936, h: 190 }} at={0.05} t={t} dur={dur} stay />}
      {items.map((item, i) => {
        const k = clamp((t - cueTime(cues, i, items.length, dur)) / 0.35);
        const s = RADAR_SPOTS[i];
        const w = Math.min(i === 3 ? 330 : 400, lineWidth(upper(item), 56 * CAP) + 70);
        const right = i % 2 === 1;
        return (
          <div
            key={i}
            style={{
              position: "absolute", left: right ? 1026 - w : s.x, top: s.y, width: w, height: 104, borderRadius: 52, background: LIME, color: INK, display: "grid", placeItems: "center",
              transform: `scale(${k === 0 ? 0 : backOut(k)})`, boxShadow: "0 0 40px rgba(140,240,0,.45)",
            }}
          >
            <Fit text={upper(item)} width={w - 60} size={56} font="anton" />
          </div>
        );
      })}
    </div>
  );
};

const Follow: React.FC<SceneProps> = ({ m, cues, t, dur }) => {
  const k = ramp(t, 0.05, 0.5);
  const click = Math.max(0.9, cueTime(cues, 0, 1, dur));
  const pressed = t >= click;
  const travel = ramp(t, Math.max(0.3, click - 0.65), 0.6, inOut);
  const press = pressed ? 1 - 0.08 * Math.max(0, 1 - (t - click) / 0.22) : 1;
  const ring = clamp((t - click) / 0.6);
  const button = m.button || "Subscribe";
  // English gets its own second state; other languages keep their word with a tick.
  const label = pressed && /^subscribe$/i.test(button) ? "Subscribed" : pressed && /^follow$/i.test(button) ? "Following" : button;
  return (
    <div style={{ position: "absolute", inset: 0, opacity: clamp(k * 1.5) * leaving(t, dur) }}>
      <div style={{ position: "absolute", inset: 0, transform: `translateY(${(1 - k) * -260}px)` }}>
        <Glass box={{ x: 90, y: 320, w: 900, h: 364 }}>
          <div style={{ position: "absolute", left: 48, top: 48, width: 118, height: 118, borderRadius: 34, background: "rgba(255,246,236,.96)", display: "grid", placeItems: "center" }}>
            <svg viewBox="0 0 24 24" width={70} height={70} fill="#1a120d"><path d="M7 4.5v15l13-7.5z" /></svg>
          </div>
          <div style={{ position: "absolute", left: 200, right: 44, top: 48, height: 118, display: "flex", alignItems: "center" }}>
            <Fit text={m.title || "More videos like this"} width={650} size={74} />
          </div>
        </Glass>
        <div
          style={{
            ...at({ x: 138, y: 526, w: 804, h: 116 }), borderRadius: 60, display: "flex", alignItems: "center", justifyContent: "center", gap: 20,
            background: pressed ? LIME : "#fff", color: INK, transform: `scale(${press})`, boxShadow: pressed ? "0 0 60px rgba(140,240,0,.5)" : "none",
          }}
        >
          {pressed && <Tick size={58} draw={ramp(t, click, 0.3)} />}
          <Fit text={upper(label)} width={640} size={68} font="anton" />
        </div>
        {ring > 0 && ring < 1 && (
          <div style={{ ...at({ x: 138 - ring * 60, y: 526 - ring * 60, w: 804 + ring * 120, h: 116 + ring * 120 }), borderRadius: 120, border: `5px solid ${LIME}`, opacity: 1 - ring }} />
        )}
        <svg
          viewBox="0 0 24 24" width={96} height={96}
          style={{ position: "absolute", left: mix(1010, 760, travel), top: mix(980, 590, travel), opacity: clamp(travel * 4), transform: `scale(${press})`, filter: "drop-shadow(0 8px 14px rgba(0,0,0,.6))" }}
        >
          <path d="M5 2.5 19.5 14l-6.4.7 3.7 6.6-2.8 1.5-3.6-6.7L5.6 21z" fill="#fff" stroke="#141004" strokeWidth={1.4} strokeLinejoin="round" />
        </svg>
      </div>
    </div>
  );
};

const SCENES: Record<StyleMoment["kind"], React.FC<SceneProps>> = {
  headline: Headline, list: List, card: Card, number: Figure, steps: Steps, compare: Compare, radar: Radar, follow: Follow,
};

// ------------------------------------------------------------- the set
const GRID = `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='72' height='72'%3E%3Cpath d='M36 0v72M0 36h72' stroke='%23fff0de' stroke-opacity='.13' stroke-width='1.4'/%3E%3Cpath d='M29.5 36h13M36 29.5v13' stroke='%23fff0de' stroke-opacity='.30' stroke-width='2.4'/%3E%3C/svg%3E")`;
const GRAIN = `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='300' height='300'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='.8' numOctaves='2' stitchTiles='stitch'/%3E%3CfeColorMatrix values='0 0 0 0 .5 0 0 0 0 .5 0 0 0 0 .5 0 0 0 1.4 -.35'/%3E%3C/filter%3E%3Crect width='300' height='300' filter='url(%23n)'/%3E%3C/svg%3E")`;

const Room: React.FC<{ room: string; time: number; bad: number; open: number }> = ({ room, time, bad, open }) => {
  const reach = open * 2400;
  const mask = open < 1 ? `radial-gradient(circle at 48% 34%, #000 ${reach - 420}px, transparent ${reach}px)` : undefined;
  // The room keeps drifting for the whole video, however long it is.
  const sway = Math.sin(time * 0.12);
  return (
    <>
      <AbsoluteFill
        style={{
          inset: -70, width: "auto", height: "auto", backgroundImage: `url("${room}")`, backgroundSize: "cover", backgroundPosition: "50% 40%",
          transform: `scale(${1.06 + 0.04 * sway})`,
        }}
      />
      <AbsoluteFill style={{ background: "linear-gradient(180deg, rgba(12,9,7,.62), rgba(12,9,7,.18) 34%, rgba(12,9,7,.34) 62%, rgba(12,9,7,.90) 100%)" }} />
      <AbsoluteFill
        style={{
          mixBlendMode: "screen", transform: `translateX(${sway * 40}px)`, opacity: 1 - bad * 0.6,
          background: "radial-gradient(ellipse 48% 33% at 4% 44%, rgba(196,92,28,.44), transparent 72%), radial-gradient(ellipse 57% 22% at 50% 20%, rgba(112,76,46,.30), transparent 74%), radial-gradient(ellipse 41% 40% at 96% 30%, rgba(108,186,8,.24), transparent 74%)",
        }}
      />
      {bad > 0 && (
        <AbsoluteFill style={{ mixBlendMode: "screen", opacity: bad, background: "linear-gradient(90deg, transparent 48%, rgba(150,10,24,.30) 62%, rgba(214,18,38,.72) 79%, rgba(150,10,24,.42) 90%, transparent 104%)" }} />
      )}
      <AbsoluteFill style={{ backgroundImage: GRID, backgroundPosition: "0 -12px", WebkitMaskImage: mask, maskImage: mask }} />
    </>
  );
};

/** A file that lies next to the clip's source video. */
const besideSource = (src: string, file: string) => src.replace(/[^/]*$/, "") + encodeURIComponent(file);

/** Seconds of the untouched recording before the set opens up. */
const RAW = 0.5;

export const EditorialGrid: React.FC<{ src: string; framing: FramingConfig; look: EditingLook }> = ({ src, framing, look }) => {
  const frame = useCurrentFrame();
  const { fps, width, height } = useVideoConfig();
  const isNear = useNearPlayhead();
  const clips = React.useMemo(() => placedClips(framing, fps), [framing, fps]);
  const placed: PlacedMoment[] = React.useMemo(() => placeMoments(framing, look, fps), [framing, look, fps]);

  const time = frame / fps;
  const { now, since, before } = momentAt(placed, frame);
  const t = (frame - since) / fps;
  const dur = now ? (now.to - now.from) / fps : 1;

  // The speaker eases from the last moment's place to this one's, then drifts in.
  const person = look.person;
  const aspect = framing.source.width / framing.source.height;
  const drift = (shot: ReturnType<typeof shotFor>, k: number) => ({ ...shot, h: shot.h * (1 + 0.035 * k) });
  const target = drift(shotFor(now?.moment ?? null, person, aspect), now ? clamp(t / dur) : 0);
  const from = before && before.moment !== now?.moment ? drift(shotFor(before.moment, person, aspect), 1) : since > 0 && now ? shotFor(null, person, aspect) : target;
  const opened = ramp(time, RAW + 0.12, 0.55, inOut); // once the recording has faded, its edge can't show
  const shot = mixShot(rawShot(person, aspect), mixShot(from, target, ramp(t, 0, 0.45, inOut)), opened);
  const box = shotBox(shot, person, aspect);
  const framed = shot.framed;

  const graded = ramp(time, RAW, 0.3, smooth);
  const badAt = now?.moment.tone === "bad" ? cueTime(now.cues, 0, 1, dur) : Infinity;
  const bad = ramp(t, badAt, 0.25, smooth) * (now ? leaving(t, dur) : 0);

  // ponytail: laid out for 9:16. Other shapes get the same tall stage, centred, with the room filling the sides.
  const scale = Math.min(width / STAGE_W, height / STAGE_H);
  const stage: React.CSSProperties = {
    position: "absolute", left: (width - STAGE_W * scale) / 2, top: (height - STAGE_H * scale) / 2, width: STAGE_W, height: STAGE_H, transform: `scale(${scale})`, transformOrigin: "0 0",
  };
  const Scene = now ? SCENES[now.moment.kind] : null;
  const grainStep = Math.floor(time * 12);
  const picture: React.CSSProperties = { position: "absolute", left: box.left, top: box.top, width: box.width, height: box.height, maxWidth: "none", maxHeight: "none" };
  const room = besideSource(src, look.room);
  const cutout = besideSource(src, look.cutout);
  // The framed speaker is cut at the card's sides and foot; the head may stick out of its top.
  const cutAt = framed > 0.001
    ? `inset(0px ${mix(0, STAGE_W - FRAME.x - FRAME.w, framed)}px ${mix(0, STAGE_H - FRAME.y - FRAME.h, framed)}px ${mix(0, FRAME.x, framed)}px round ${FRAME.r * framed}px)`
    : undefined;
  const volume = framing.sourceVolume ?? 1;

  return (
    <AbsoluteFill style={{ backgroundColor: "#0c0907", overflow: "hidden", color: "#fff" }}>
      <Room room={room} time={time} bad={bad} open={ramp(time, RAW, 0.8, (x) => 1 - (1 - x) ** 2)} />

      <div style={stage}>
        {framed > 0.001 && (
          <div style={{ ...at(FRAME), borderRadius: FRAME.r, overflow: "hidden", opacity: framed, boxShadow: "0 44px 90px 10px rgba(0,0,0,.7)" }}>
            <AbsoluteFill style={{ backgroundImage: `url("${room}")`, backgroundSize: "cover", filter: "brightness(2.1)" }} />
          </div>
        )}
        {Scene && now && time > RAW - 0.1 && <Scene aspect={aspect} key={`${now.moment.id}-${now.from}`} m={now.moment} cues={now.cues} t={now.from === 0 ? t - RAW : t} dur={now.from === 0 ? dur - RAW : dur} />}
      </div>

      {/* The speaker, on their own transparent layer, in front of the words. Their
          grade and shadow are in the file: as CSS filters they were 60% of an export. */}
      <div style={{ ...stage, clipPath: cutAt }}>
        {clips.filter((c) => isNear(c.outStart, c.outDuration)).map((c) => {
          const trimBefore = Math.round((c.sourceStart / framing.source.fps) * fps);
          return (
            <Sequence key={`${c.sourceStart}-${c.outStart}`} from={c.outStart} durationInFrames={c.outDuration} premountFor={PREMOUNT_FRAMES}>
              <Audio src={src} trimBefore={trimBefore} volume={volume} />
              <Video
                src={cutout} muted trimBefore={trimBefore} _experimentalInitiallyDrawCachedFrame
                style={picture}
              />
              {/* The untouched recording, only while the set opens up. */}
              {c.outStart < (RAW + 0.4) * fps && graded < 1 && (
                <Video src={src} muted trimBefore={trimBefore} _experimentalInitiallyDrawCachedFrame style={{ ...picture, opacity: 1 - graded }} />
              )}
            </Sequence>
          );
        })}
      </div>

      <div style={{ ...stage, pointerEvents: "none" }}>
        {framed > 0.001 && (
          <div style={{ ...at(FRAME), borderRadius: FRAME.r, opacity: framed, boxShadow: "inset 0 0 0 3px rgba(255,245,232,.8)", clipPath: `inset(${FRAME.h * 0.42}px 0 0 0)` }} />
        )}
      </div>

      <AbsoluteFill style={{ opacity: graded, pointerEvents: "none" }}>
        <AbsoluteFill style={{ background: "radial-gradient(ellipse 83% 69% at 50% 47%, transparent 46%, rgba(6,4,3,.46)), linear-gradient(180deg, transparent 70%, rgba(8,5,4,.80))" }} />
        <AbsoluteFill
          style={{ inset: -260, width: "auto", height: "auto", opacity: 0.13, mixBlendMode: "overlay", backgroundImage: GRAIN, transform: `translate(${((grainStep * 97) % 240) - 120}px, ${((grainStep * 61) % 240) - 120}px)` }}
        />
      </AbsoluteFill>
    </AbsoluteFill>
  );
};
