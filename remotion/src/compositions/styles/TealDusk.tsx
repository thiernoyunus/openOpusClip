import React from "react";
import { AbsoluteFill } from "remotion";
import { clamp, closeShot, cueTime, fitText, inOut, listAbove, mix, ramp, smooth, textWidth, type Frame } from "../../lib/editingStyle";
import { Cross, FollowingRoom, Line, Pointer, Stack, Tick, leaving, pop, pressing, shake, upper, type Scene, type StyleDef } from "./kit";

/**
 * The "Teal Dusk" editing style: the speaker's own bright room, calm cream cards
 * with ink-green type, and one amber-to-coral pill for the word that matters.
 * Full scenes stand on a deep teal wall with the speaker in a rounded window.
 *
 * The look follows the Teal Dusk theme of AI Video Library
 * (github.com/Aaryan6/ai-video-library), MIT License, Copyright (c) 2026
 * Aaryan6. See THIRD_PARTY_NOTICES.md.
 */

const INK = "#0b2e33";
const CREAM = "#fbf3e6";
const SUN = "linear-gradient(100deg, #ffd06e, #ff8a5c)";
const CORAL = "#f0593e";
const TEAL = "linear-gradient(165deg, #1b737a, #0d3f45 58%, #08262b)";
const WINDOW: Frame = { x: 130, y: 1010, w: 820, h: 640, r: 72, top: 930, head: 360 };
const LIFT = "0 26px 60px rgba(6,32,36,.28)";

const Sheet: React.FC<React.PropsWithChildren<{ x: number; y: number; w: number; h: number; k: number; r?: number; from?: [number, number]; style?: React.CSSProperties }>> = ({
  x, y, w, h, k, r = 44, from = [0, 90], style, children,
}) => (
  <div style={{ position: "absolute", left: x, top: y, width: w, height: h, borderRadius: r, background: CREAM, boxShadow: LIFT, opacity: clamp(k * 1.6), transform: `translate(${(1 - k) * from[0]}px, ${(1 - k) * from[1]}px)`, ...style }}>
    {children}
  </div>
);
const SunPill: React.FC<{ text?: string; y: number; k: number; size?: number; bad?: boolean; on?: number }> = ({ text, y, k, size = 100, bad, on = 1 }) => {
  if (!text) return null;
  const s = Math.min(size, 780 / Math.max(0.1, textWidth(text, "tight", 1)));
  return (
    <Stack y={y} opacity={on * clamp(k * 2)}>
      <div style={{ padding: `${s * 0.16}px ${s * 0.46}px ${s * 0.2}px`, borderRadius: s, background: bad ? CORAL : SUN, transform: `scale(${mix(0.7, 1, k)})`, boxShadow: "0 18px 50px rgba(160,70,30,.35)" }}>
        <Line text={text} font="tight" size={s} width={800} color={bad ? "#fff" : INK} />
      </div>
    </Stack>
  );
};
/** The bars of a voice, growing in from the right edge. */
const Bars: React.FC<{ t: number; w: number; h: number; k: number }> = ({ t, w, h, k }) => (
  <svg width={w} height={h} style={{ position: "absolute", right: 0, top: 0 }}>
    {Array.from({ length: Math.floor(h / 26) }, (_, i) => {
      const n = h / 26;
      const reach = Math.sin((i / n) * Math.PI) * (0.5 + 0.5 * Math.sin(i * 1.7 + t * 4) * Math.sin(i * 0.6 - t * 2.4)) * w * k;
      return <rect key={i} x={w - reach} y={i * 26 + 6} width={reach + 20} height={13} rx={6.5} fill={i % 3 ? "#ffc562" : "#ff8a5c"} />;
    })}
  </svg>
);

const HeadlineBehind: Scene = ({ m, t, dur }) => {
  if (!m.behind) return null;
  const k = ramp(t, 0, 0.55);
  const f = fitText(m.title ?? "", "tight", { w: 860, h: 170 }, 1, 1);
  return (
    <div style={{ position: "absolute", left: 60, top: 200, width: 960, height: 760, borderRadius: 64, overflow: "hidden", background: TEAL, boxShadow: LIFT, opacity: clamp(k * 2) * leaving(t, dur), transform: `translateY(${(1 - k) * 140}px)` }}>
      <div style={{ position: "absolute", right: 0, top: 262, width: 330, height: 470 }}><Bars t={t} w={330} h={470} k={ramp(t, 0.15, 0.8)} /></div>
      <div style={{ position: "absolute", left: 50, top: 46 + (170 - f.h) / 2 }}>
        <Line text={m.title} font="tight" size={f.size} width={9999} at={0.1} t={t} color={CREAM} style={{ lineHeight: 1.1 }} />
      </div>
    </div>
  );
};
const HeadlineFront: Scene = ({ m, cues, t, dur, chest }) => {
  const on = leaving(t, dur);
  const accentAt = cueTime(cues, 0, 1, dur);
  if (m.behind) return <SunPill text={m.accent} y={chest + 70} k={pop(t, accentAt)} on={on} bad={m.tone === "bad"} />;
  if (!m.accent) return <SunPill text={m.title} y={chest + 60} k={pop(t, 0.05)} size={120} on={on} bad={m.tone === "bad"} />;
  return (
    <>
      <Stack y={chest} opacity={on}>
        <div style={{ padding: "14px 34px 18px", borderRadius: 60, background: "rgba(11,46,51,.94)", opacity: ramp(t, 0, 0.3), transform: `translateY(${(1 - ramp(t, 0, 0.4)) * 30}px)` }}>
          <Line text={m.title} font="tight" size={64} width={820} color={CREAM} at={0.05} t={t} />
        </div>
      </Stack>
      <SunPill text={m.accent} y={chest + 118} k={pop(t, accentAt)} size={112} on={on} bad={m.tone === "bad"} />
    </>
  );
};

const Switch: React.FC<{ k: number; size: number; bad?: boolean }> = ({ k, size, bad }) => (
  <div style={{ position: "relative", width: size * 1.75, height: size, borderRadius: size, flex: "none", background: "#cfd9d6", overflow: "hidden" }}>
    <AbsoluteFill style={{ background: bad ? CORAL : SUN, opacity: k }} />
    <div style={{ position: "absolute", top: size * 0.1, left: mix(size * 0.1, size * 0.85, k), width: size * 0.8, height: size * 0.8, borderRadius: "50%", background: "#fff", boxShadow: "0 3px 8px rgba(0,0,0,.25)" }} />
  </div>
);
const List: Scene = ({ m, cues, t, dur, aspect }) => {
  const items = (m.items ?? []).slice(0, 4);
  const above = listAbove(aspect);
  const w = above ? 820 : 560;
  const top = m.title ? 130 : 34;
  const row = above ? 110 : 128;
  const k = ramp(t, 0, 0.55);
  return (
    <div style={{ position: "absolute", inset: 0, opacity: leaving(t, dur) }}>
      <Sheet x={above ? 130 : 36} y={above ? 290 : 400} w={w} h={top + items.length * row + 26} k={k} from={[-260, 0]}>
        <div style={{ position: "absolute", left: 40, top: 38 }}><Line text={m.title} font="tight" size={66} width={w - 80} color={INK} /></div>
        {items.map((item, i) => {
          const start = cueTime(cues, i, items.length, dur);
          return (
            <div key={i} style={{ position: "absolute", left: 40, right: 36, top: top + i * row, height: row, display: "flex", alignItems: "center", justifyContent: "space-between", borderTop: i || m.title ? "2px solid rgba(11,46,51,.12)" : undefined, opacity: mix(0.42, 1, ramp(t, start, 0.3)) }}>
              <Line text={item} font="tight" size={48} width={w - 200} color={INK} />
              <Switch size={58} k={ramp(t, start, 0.3, smooth)} bad={m.tone === "bad"} />
            </div>
          );
        })}
      </Sheet>
    </div>
  );
};

const Card: Scene = ({ m, cues, t, dur }) => {
  const turn = cueTime(cues, 0, 1, dur);
  const pill = m.button || m.accent;
  const h = 196 + (m.detail ? 66 : 0) + (pill ? 122 : 0);
  const bad = m.tone === "bad";
  return (
    <div style={{ position: "absolute", inset: 0, opacity: leaving(t, dur) }}>
      <Sheet x={90} y={300 + (384 - h) / 2} w={900} h={h} k={ramp(t, 0.02, 0.55)} style={{ marginLeft: bad ? shake(t, turn) : 0 }}>
        <div style={{ position: "absolute", left: 0, top: 44, bottom: 44, width: 14, borderRadius: "0 14px 14px 0", background: bad ? CORAL : SUN }} />
        <div style={{ position: "absolute", left: 60, right: 50, top: 0, bottom: 0, display: "flex", flexDirection: "column", justifyContent: "center", alignItems: "flex-start", gap: 8 }}>
          <Line text={m.title} font="tight" size={108} width={780} color={INK} at={0.1} t={t} />
          <Line text={m.detail} font="tight" size={46} width={780} color="rgba(11,46,51,.68)" style={{ fontWeight: 500 }} />
          {pill && (
            <div style={{ marginTop: 14, height: 96, padding: "0 40px 0 28px", borderRadius: 50, display: "flex", alignItems: "center", gap: 16, background: bad ? CORAL : SUN, transform: `scale(${pop(t, turn)})`, transformOrigin: "0 50%" }}>
              {bad ? <Cross size={44} /> : <Tick size={48} color={INK} draw={ramp(t, turn + 0.12, 0.3)} />}
              <Line text={pill} font="tight" size={58} width={600} color={bad ? "#fff" : INK} />
            </div>
          )}
        </div>
      </Sheet>
    </div>
  );
};

const Figure: Scene = ({ m, t, dur }) => {
  const bad = m.tone === "bad";
  const draw = ramp(t, 0.15, Math.min(1.5, dur * 0.6), inOut);
  const curve = bad ? "M-20 420 C 260 380, 420 440, 620 660 S 960 830, 1100 850" : "M-20 850 C 260 830, 420 760, 600 600 S 900 330, 1100 300";
  const value = m.value || m.title || "";
  const f = fitText(value, "tight", { w: 900, h: 230 }, 1, 1);
  return (
    <div style={{ position: "absolute", inset: 0, opacity: leaving(t, dur) }}>
      <svg width={1080} height={1000} style={{ position: "absolute", left: 0, top: 0 }} fill="none">
        <defs><linearGradient id="teal-sun" x1="0" x2="1"><stop stopColor={bad ? CORAL : "#ffd06e"} /><stop offset="1" stopColor={bad ? CORAL : "#ff8a5c"} /></linearGradient></defs>
        <path d={curve} stroke="url(#teal-sun)" strokeWidth={12} strokeLinecap="round" pathLength={1} strokeDasharray="1 1" strokeDashoffset={1 - draw} />
      </svg>
      <Stack y={330}><Line text={value} font="tight" size={f.size} width={9999} at={0.05} t={t} color={CREAM} style={{ lineHeight: 1, fontWeight: 800, textShadow: "0 10px 40px rgba(4,30,34,.7)" }} /></Stack>
      {m.value && <SunPill text={m.title} y={640} k={pop(t, 0.4)} size={70} bad={bad} />}
    </div>
  );
};

const Steps: Scene = ({ m, cues, t, dur }) => {
  const items = (m.items ?? []).slice(0, 4);
  const pitch = Math.min(196, 610 / Math.max(1, items.length));
  const h = pitch - 24;
  return (
    <div style={{ position: "absolute", inset: 0, opacity: leaving(t, dur) }}>
      {items.map((item, i) => {
        const start = cueTime(cues, i, items.length, dur);
        const live = t < (i + 1 < items.length ? cueTime(cues, i + 1, items.length, dur) : dur);
        return (
          <Sheet key={i} x={90 + i * 24} y={290 + i * pitch} w={860} h={h} k={ramp(t, start, 0.5)} from={[220, 0]} r={h * 0.36}>
            <div style={{ position: "absolute", inset: 0, display: "flex", alignItems: "center", gap: 34, paddingLeft: h * 0.17 }}>
              <div style={{ width: h * 0.66, height: h * 0.66, borderRadius: h * 0.24, background: live ? SUN : "#d9e2de", display: "grid", placeItems: "center" }}>
                <Line text={String(i + 1)} font="tight" size={h * 0.44} width={200} color={INK} />
              </div>
              <Line text={item} font="tight" size={Math.min(72, h * 0.46)} width={820 - h} color={INK} />
            </div>
          </Sheet>
        );
      })}
    </div>
  );
};

const Compare: Scene = ({ m, cues, t, dur }) => (
  <div style={{ position: "absolute", inset: 0, opacity: leaving(t, dur) }}>
    {(m.items ?? []).slice(0, 2).map((item, i) => {
      const start = cueTime(cues, i, 2, dur);
      const good = i === 1;
      return (
        <Sheet key={i} x={64 + i * 486} y={good ? 300 : 350} w={466} h={good ? 540 : 440} k={ramp(t, start, 0.5)} from={[good ? 200 : -200, 0]} style={good ? undefined : { background: "#cddad7" }}>
          <div style={{ position: "absolute", inset: 0, display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 36 }}>
            <div style={{ width: 170, height: 170, borderRadius: "50%", background: good ? SUN : "#9fb3b0", display: "grid", placeItems: "center", transform: `scale(${pop(t, start + 0.2)})` }}>
              {good ? <Tick size={106} color={INK} draw={ramp(t, start + 0.3, 0.3)} /> : <Cross size={90} />}
            </div>
            <Line text={item} font="tight" size={86} width={400} color={good ? INK : "rgba(11,46,51,.7)"} />
          </div>
        </Sheet>
      );
    })}
  </div>
);

const Radar: Scene = ({ m, cues, t, dur }) => {
  const items = (m.items ?? []).slice(0, 4);
  const top = m.title ? 460 : 340;
  return (
    <div style={{ position: "absolute", inset: 0, opacity: leaving(t, dur) }}>
      <svg width={1080} height={1920} style={{ position: "absolute", left: 0, top: 0 }} fill="none">
        {[0, 1, 2, 3].map((i) => {
          const k = (t * 0.35 + i / 4) % 1;
          return <circle key={i} cx={540} cy={1010} r={280 + k * 620} stroke={i % 2 ? "#ff8a5c" : "#1b737a"} strokeWidth={7} opacity={Math.sin(k * Math.PI) * 0.6 * ramp(t, 0, 0.4)} />;
        })}
      </svg>
      <Stack y={290} opacity={ramp(t, 0, 0.3)}><div style={m.title ? { padding: "10px 34px 16px", borderRadius: 60, background: "rgba(11,46,51,.94)" } : undefined}><Line text={m.title} font="tight" size={84} width={820} color={CREAM} at={0.05} t={t} /></div></Stack>
      {items.map((item, i) => {
        const w = Math.min(470, textWidth(item, "tight", 56) + 100);
        const middle = items.length === 1 ? 540 : i % 2 ? 790 : 290;
        return (
          <div key={i} style={{ position: "absolute", left: clamp(middle - w / 2, 40, 1040 - w), top: top + Math.floor(i / 2) * 140 + (i % 2) * 40 + Math.sin(t * 1.7 + i * 2) * 7, width: w, height: 112, borderRadius: 56, background: i % 2 ? SUN : CREAM, boxShadow: LIFT, display: "grid", placeItems: "center", transform: `scale(${pop(t, cueTime(cues, i, items.length, dur))})` }}>
            <Line text={item} font="tight" size={56} width={w - 80} color={INK} />
          </div>
        );
      })}
    </div>
  );
};

const Follow: Scene = ({ m, cues, t, dur }) => {
  const b = pressing(t, cues, dur, m.button || "Subscribe");
  return (
    <div style={{ position: "absolute", inset: 0, opacity: leaving(t, dur) }}>
      <Sheet x={90} y={300} w={900} h={380} k={ramp(t, 0.02, 0.55)}>
        <Stack y={46} w={900}><Line text={m.title && upper(m.title) !== upper(m.button) ? m.title : "More videos like this"} font="tight" size={72} width={800} color={INK} /></Stack>
        <div style={{ position: "absolute", left: 50, top: 176, width: 800, height: 154, borderRadius: 77, background: b.pressed ? INK : SUN, display: "flex", alignItems: "center", justifyContent: "center", gap: 20, transform: `scale(${b.squeeze})` }}>
          {b.pressed && <Tick size={70} color="#ffc562" draw={b.draw} />}
          <Line text={b.label} font="tight" size={86} width={640} color={b.pressed ? CREAM : INK} />
        </div>
        {b.ring > 0 && b.ring < 1 && <div style={{ position: "absolute", left: 50 - b.ring * 50, top: 176 - b.ring * 50, width: 800 + b.ring * 100, height: 154 + b.ring * 100, borderRadius: 200, border: "6px solid #ff8a5c", opacity: 1 - b.ring }} />}
      </Sheet>
      <Pointer size={110} style={{ left: mix(1000, 780, b.travel), top: mix(930, 560, b.travel), opacity: clamp(b.travel * 4), transform: `scale(${b.squeeze})` }} />
    </div>
  );
};

export const tealDusk: StyleDef = {
  ground: "#0d3f45",
  raw: 0,
  shot: (m, p, aspect) => closeShot(m, p, aspect, WINDOW),
  roomFollows: true,
  Room: (room) => <FollowingRoom {...room} />,
  Stage: ({ time }) => (
    <AbsoluteFill style={{ background: TEAL }}>
      <svg width="100%" height="100%" viewBox="0 0 1080 1920" preserveAspectRatio="xMidYMid slice" fill="none">
        {Array.from({ length: 12 }, (_, i) => (
          <path key={i} d={`M-40 ${240 + i * 26} C 300 ${120 + i * 40 + Math.sin(time * 0.7) * 40}, 700 ${620 - i * 22}, 1120 ${200 + i * 34 + Math.cos(time * 0.6) * 40}`} stroke="#ffc562" strokeOpacity={0.1} strokeWidth={2.5} />
        ))}
      </svg>
    </AbsoluteFill>
  ),
  frame: WINDOW,
  frameStyle: { shadow: "0 44px 90px rgba(3,20,24,.55)", ring: `inset 0 0 0 8px ${CREAM}`, ringClip: "inset(44% 0 0 0)" },
  behind: { headline: HeadlineBehind, list: List, card: Card, number: Figure, steps: Steps, compare: Compare, radar: Radar, follow: Follow },
  front: { headline: HeadlineFront },
  Overlay: () => <AbsoluteFill style={{ background: "linear-gradient(180deg, transparent 62%, rgba(8,38,43,.42) 100%)" }} />,
};
