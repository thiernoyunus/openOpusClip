import React from "react";
import type { LookPerson, StyleMoment } from "../../lib/types";
import {
  backOut, clamp, cueTime, inOut, ramp, textFits, textWidth, type Frame, type Shot, type StyleFont,
} from "../../lib/editingStyle";

/** The parts every editing style is built from. */

export type Box = { x: number; y: number; w: number; h: number };
export interface SceneProps {
  m: StyleMoment;
  /** Seconds from the start of the moment to each spoken part. */
  cues: number[];
  t: number;
  dur: number;
  /** Width over height of the recording. */
  aspect: number;
  /** Just below the speaker's chin: the first place where words are clear of the face. */
  chest: number;
}
export type Scene = React.FC<SceneProps>;
export type Scenes = Partial<Record<StyleMoment["kind"], Scene>>;

export interface RoomProps {
  room: string;
  time: number;
  /** 0 to 1 while something goes wrong. */
  bad: number;
  /** 0 to 1 while the set opens up over the untouched recording. */
  open: number;
  /** Where the room's picture goes, in the same place as the speaker's; unset fills the frame. */
  box: { left: number; top: number; width: number; height: number } | null;
}

/** One editing style. StyledVideo does everything that isn't in here. */
export interface StyleDef {
  ground: string;
  /** Seconds of the untouched recording before the set opens up. */
  raw: number;
  shot: (m: StyleMoment | null, p: LookPerson, aspect: number) => Shot;
  Room: React.FC<RoomProps>;
  /** Set: the room moves with the speaker, as in one recording. Unset: it is a set of its own. */
  roomFollows: boolean;
  /** What a framed speaker's card stands on; without one it stands in the room. */
  Stage?: React.FC<{ time: number; bad: number }>;
  frame: Frame;
  frameStyle: { shadow: string; ring: string; ringClip?: string; roomFilter?: string };
  /** Drawn on top of the card, inside its box. */
  FrameOver?: React.FC;
  /** The turn of the framed card, `k` from 0 to 1 over the moment. */
  tilt?: (k: number) => string;
  /** Behind the speaker, and in front of them. */
  behind: Scenes;
  front: Scenes;
  Overlay: React.FC<{ time: number }>;
}

export const at = (b: Box): React.CSSProperties => ({ position: "absolute", left: b.x, top: b.y, width: b.w, height: b.h });
export const upper = (s?: string) => (s ?? "").trim().toLocaleUpperCase();
/** 1 while the moment is on, falling to 0 over its last 0.18 s. */
export const leaving = (t: number, dur: number) => clamp((dur - t) / 0.18);
/** One shake, for something that just got blocked. */
export const shake = (t: number, hit: number) => (t < hit || t > hit + 0.35 ? 0 : Math.sin((t - hit) * 55) * 12 * (1 - (t - hit) / 0.35));

export const Tick: React.FC<{ size: number; color: string; draw?: number }> = ({ size, color, draw = 1 }) => (
  <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke={color} strokeWidth={4} strokeLinecap="round" strokeLinejoin="round">
    <path d="m4 13 5 5L20 6" pathLength={1} strokeDasharray="1 1" strokeDashoffset={1 - draw} />
  </svg>
);
export const Cross: React.FC<{ size: number; color?: string }> = ({ size, color = "#fff" }) => (
  <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke={color} strokeWidth={4} strokeLinecap="round">
    <path d="M5 5l14 14M19 5 5 19" />
  </svg>
);
export const Pointer: React.FC<{ size: number; style?: React.CSSProperties }> = ({ size, style }) => (
  <svg viewBox="0 0 24 24" width={size} height={size} style={{ position: "absolute", filter: "drop-shadow(0 8px 14px rgba(0,0,0,.5))", ...style }}>
    <path d="M5 2.5 19.5 14l-6.4.7 3.7 6.6-2.8 1.5-3.6-6.7L5.6 21z" fill="#fff" stroke="#111" strokeWidth={1.4} strokeLinejoin="round" />
  </svg>
);

const FACE: Record<StyleFont, React.CSSProperties> = {
  black: { fontFamily: "'Inter', 'Noto Sans Arabic', Arial, sans-serif", fontWeight: 900, letterSpacing: "-.03em", wordSpacing: ".07em" },
  inter: { fontFamily: "'Inter', 'Noto Sans Arabic', Arial, sans-serif", fontWeight: 650, letterSpacing: "-.02em" },
  thin: { fontFamily: "'Inter', 'Noto Sans Arabic', Arial, sans-serif", fontWeight: 300, letterSpacing: "-.02em" },
  tight: { fontFamily: "'Inter Tight', 'Inter', 'Noto Sans Arabic', Arial, sans-serif", fontWeight: 700, letterSpacing: "-.015em" },
  serif: { fontFamily: "'Instrument Serif', 'Noto Sans Arabic', Georgia, serif", fontStyle: "italic", fontWeight: 400 },
  anton: { fontFamily: "'Anton', 'Noto Sans Arabic', Impact, sans-serif", fontWeight: 400, letterSpacing: "-.006em" },
};

/**
 * One line of text that shrinks to `width`. With `t` its words (or letters)
 * come out of a blur one after the other, from `at`.
 */
export const Line: React.FC<{
  text?: string; font: StyleFont; size: number; width: number; at?: number; t?: number; letters?: boolean;
  /** The colour the text flashes in before it settles. */
  flash?: string; color?: string; style?: React.CSSProperties;
}> = ({ text = "", font, size, width, at: start = 0, t, letters, flash, color = "#fff", style }) => {
  const s = text.trim();
  if (!s) return null;
  const fitted = size * Math.min(1, width / Math.max(1, textWidth(s, font, size)));
  const base: React.CSSProperties = { ...FACE[font], fontSize: fitted, lineHeight: 1.14, whiteSpace: "pre", color, ...style };
  const parts = letters && textFits(s) ? [...s] : s.split(/(?<=\s)/);
  const step = letters ? 0.022 : 0.07;
  if (t === undefined || t > start + parts.length * step + 0.6) return <div dir="auto" style={base}>{s}</div>;
  return (
    <div dir="auto" style={base}>
      {parts.map((part, i) => {
        const k = ramp(t, start + i * step, 0.38, (x) => 1 - (1 - x) ** 3);
        return (
          <span
            key={i}
            style={{
              display: "inline-block", opacity: k, transform: `translateY(${(1 - k) * 0.16}em)`,
              filter: k > 0 && k < 1 ? `blur(${((1 - k) * fitted) / 7}px)` : undefined, color: flash && k < 0.8 ? flash : undefined,
            }}
          >
            {part}
          </span>
        );
      })}
    </div>
  );
};

/** Lines under each other, centred on the stage (or in a column), from `y`. */
export const Stack: React.FC<React.PropsWithChildren<{ y: number; x?: number; w?: number; align?: "center" | "flex-start"; opacity?: number; style?: React.CSSProperties }>> = ({
  y, x = 0, w = 1080, align = "center", opacity = 1, style, children,
}) => (
  <div style={{ position: "absolute", left: x, top: y, width: w, display: "flex", flexDirection: "column", alignItems: align, opacity, ...style }}>{children}</div>
);

/** The timing of a button that gets pressed by a pointer at the spoken word. */
export const pressing = (t: number, cues: number[], dur: number, label: string) => {
  const click = Math.max(0.9, cueTime(cues, 0, 1, dur));
  const pressed = t >= click;
  return {
    pressed,
    travel: ramp(t, Math.max(0.3, click - 0.65), 0.6, inOut),
    squeeze: pressed ? 1 - 0.08 * Math.max(0, 1 - (t - click) / 0.22) : 1,
    ring: clamp((t - click) / 0.6),
    draw: ramp(t, click, 0.3),
    // English gets its own second state; other languages keep their word with a tick.
    label: pressed && /^subscribe$/i.test(label) ? "Subscribed" : pressed && /^follow$/i.test(label) ? "Following" : label,
  };
};

export const pop = (t: number, start: number, seconds = 0.35) => {
  const k = clamp((t - start) / seconds);
  return k === 0 ? 0 : backOut(k);
};

/** The real room, out of focus, moving with the speaker. Above the recording's edge its top row goes on. */
export const FollowingRoom: React.FC<React.PropsWithChildren<Pick<RoomProps, "room" | "box">>> = ({ room, box: source, children }) => {
  // A tall recording can be narrower than the card it stands in: the wall is stretched to fill it.
  const wide = source && Math.max(source.width, 1080);
  const box = source && wide && { ...source, left: source.left - (wide - source.width) / 2, width: wide };
  const image: React.CSSProperties = { position: "absolute", backgroundImage: `url("${room}")`, backgroundRepeat: "no-repeat" };
  return (
    <>
      {box ? (
        <>
          {box.top > 0 && <div style={{ ...image, left: box.left, top: 0, width: box.width, height: box.top + 2, backgroundSize: "100% 4000%", backgroundPosition: "0 0" }} />}
          <div style={{ ...image, ...box, backgroundSize: "100% 100%" }} />
        </>
      ) : (
        <div style={{ ...image, inset: 0, backgroundSize: "cover", backgroundPosition: "50% 40%" }} />
      )}
      {children}
    </>
  );
};
