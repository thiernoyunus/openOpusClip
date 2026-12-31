import React from "react";
import { AbsoluteFill } from "remotion";
import { CAP, clamp, closeShot, cueTime, fitLine, listAbove, mix, ramp, textWidth, type Frame } from "../../lib/editingStyle";
import { Cross, FollowingRoom, Line, Pointer, Stack, Tick, leaving, pop, pressing, shake, upper, type Scene, type StyleDef } from "./kit";

/**
 * The "Marigold" editing style: small white words, heavy white capitals, and one
 * word in glowing marigold handwriting laid over them; big yellow capitals behind
 * the head. Full scenes are a black room with the speaker in a tilted frame.
 *
 * The look follows the Marigold theme of AI Video Library
 * (github.com/Aaryan6/ai-video-library), MIT License, Copyright (c) 2026
 * Aaryan6. See THIRD_PARTY_NOTICES.md.
 */

const GOLD = "#ffcd30";
const RED = "#ec1e2c";
const BLACK = "#0a0a0b";
const SLATE = "linear-gradient(170deg, #26262a, #141416)";
const FRAME: Frame = { x: 90, y: 250, w: 900, h: 600, r: 40, top: 318, head: 390 };
const SHADE = "0 4px 22px rgba(0,0,0,.65)";

const Script: React.FC<{ text?: string; size: number; width?: number; at: number; t: number; bad?: boolean; style?: React.CSSProperties }> = ({ text, size, width = 900, at, t, bad, style }) => (
  <Line text={text} font="serif" size={size} width={width} at={at} t={t} color={bad ? "#ff4452" : GOLD} style={{ lineHeight: 1, textShadow: bad ? "0 0 34px rgba(236,30,44,.8), 0 4px 18px rgba(0,0,0,.6)" : "0 0 34px rgba(255,190,30,.6), 0 4px 18px rgba(0,0,0,.6)", ...style }} />
);

const HeadlineBehind: Scene = ({ m, t, dur }) => {
  if (!m.behind) return null;
  const s = upper(m.title);
  const f = fitLine(s, { x: 40, y: 180, w: 1000, h: 380 });
  const size = f.h / CAP;
  return (
    <div style={{ position: "absolute", left: 40, top: 480 + f.h * 0.22 - f.h - 0.317 * size, width: 1000, opacity: leaving(t, dur) }}>
      <Line
        text={s} font="anton" size={size} width={9999} at={0.03} t={t} letters color={GOLD}
        style={{ lineHeight: 1.505, width: 1000 / f.stretch, textAlign: "center", transform: `scaleX(${f.stretch})`, transformOrigin: "0 0", textShadow: "0 0 46px rgba(255,195,40,.55)" }}
      />
    </div>
  );
};
const HeadlineFront: Scene = ({ m, cues, t, dur, chest }) => {
  const on = leaving(t, dur);
  const accentAt = cueTime(cues, 0, 1, dur);
  const bad = m.tone === "bad";
  if (m.behind) return <Stack y={chest + 50} opacity={on}><Script text={m.accent} size={190} at={accentAt} t={t} bad={bad} /></Stack>;
  if (!m.accent) return <Stack y={chest + 40} opacity={on}><Script text={m.title} size={190} at={0.05} t={t} bad={bad} /></Stack>;
  const f = fitLine(upper(m.title), { x: 0, y: 0, w: 860, h: 150 });
  return (
    <>
      <Stack y={chest + 2} opacity={on}><Line text={upper(m.title)} font="anton" size={f.h / CAP} width={940} at={0.03} t={t} style={{ lineHeight: 1.1, textShadow: SHADE }} /></Stack>
      <Stack y={chest + 128} opacity={on}><Script text={m.accent} size={176} at={accentAt} t={t} bad={bad} style={{ transform: "rotate(-3deg)" }} /></Stack>
    </>
  );
};

const List: Scene = ({ m, cues, t, dur, aspect }) => {
  const items = (m.items ?? []).slice(0, 4);
  const above = listAbove(aspect);
  const x = above ? 130 : 48;
  const y = above ? 1010 : 580;
  const pitch = above ? 100 : 150;
  const dot = above ? 64 : 80;
  return (
    <div style={{ position: "absolute", inset: 0, opacity: leaving(t, dur) }}>
      <Stack y={above ? 880 : 330} x={x} w={960} align="flex-start"><Script text={m.title} size={above ? 130 : 190} width={940} at={0.03} t={t} /></Stack>
      <div style={{ position: "absolute", left: x + dot / 2 - 3, top: y + dot / 2, width: 6, height: (items.length - 1) * pitch * ramp(t, cueTime(cues, 0, items.length, dur), Math.max(0.3, dur * 0.6)), background: "rgba(255,255,255,.55)" }} />
      {items.map((item, i) => {
        const start = cueTime(cues, i, items.length, dur);
        return (
          <div key={i} style={{ position: "absolute", left: x, top: y + i * pitch, height: dot, display: "flex", alignItems: "center", gap: 26 }}>
            <div style={{ width: dot, height: dot, borderRadius: "50%", background: m.tone === "bad" ? RED : GOLD, display: "grid", placeItems: "center", transform: `scale(${pop(t, start)})`, boxShadow: "0 6px 26px rgba(0,0,0,.4)" }}>
              {m.tone === "bad" ? <Cross size={dot * 0.55} /> : <Tick size={dot * 0.62} color={BLACK} draw={ramp(t, start + 0.12, 0.3)} />}
            </div>
            <Line text={item} font="tight" size={62} width={above ? 760 : 460} at={start + 0.05} t={t} style={{ textShadow: SHADE }} />
          </div>
        );
      })}
    </div>
  );
};

const Card: Scene = ({ m, cues, t, dur }) => {
  const k = ramp(t, 0.02, 0.6);
  const turn = cueTime(cues, 0, 1, dur);
  const bad = m.tone === "bad";
  const word = m.accent || m.button;
  const tall = !!word && !!m.detail;
  return (
    <div style={{ position: "absolute", inset: 0, perspective: 1500, opacity: clamp(k * 2) * leaving(t, dur) }}>
      <div
        style={{
          position: "absolute", left: 80, top: 300 - (tall ? 22 : 0), width: 920, height: tall ? 416 : 370, borderRadius: 40, background: SLATE, boxShadow: `inset 0 0 0 3px ${bad ? RED : "rgba(255,255,255,.2)"}, 0 40px 90px rgba(0,0,0,.5)`,
          transform: `translate(${bad ? shake(t, turn) : 0}px, ${(1 - k) * 110}px) rotateY(${mix(12, 5, k)}deg) rotateZ(${mix(-4, -1.6, k)}deg)`,
          display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center",
        }}
      >
        <Line text={upper(m.title)} font="anton" size={tall ? 140 : 156} width={820} at={0.1} t={t} style={{ lineHeight: 1.15 }} />
        {word ? <Script text={word} size={150} width={800} at={turn} t={t} bad={bad} style={{ marginTop: -26 }} />
          : <div style={{ width: 800 * ramp(t, 0.35, 0.6), height: 10, borderRadius: 5, background: bad ? RED : GOLD, margin: "8px 0 14px" }} />}
        <Line text={m.detail} font="tight" size={46} width={820} color="rgba(255,255,255,.75)" style={{ fontWeight: 550 }} />
      </div>
    </div>
  );
};

// The black room: the words stand under the frame.
const Figure: Scene = ({ m, t, dur }) => {
  const f = fitLine(upper(m.value || m.title), { x: 90, y: 940, w: 900, h: 270 });
  const bad = m.tone === "bad";
  return (
    <div style={{ position: "absolute", inset: 0, opacity: leaving(t, dur) }}>
      <Stack y={900}><Line text={upper(m.value || m.title)} font="anton" size={f.h / CAP} width={940} at={0.03} t={t} letters color={bad ? RED : GOLD} style={{ lineHeight: 1.15, textShadow: `0 0 50px rgba(${bad ? "236,30,44" : "255,195,40"},.5)` }} /></Stack>
      {m.value && <Stack y={1240}><Script text={m.title} size={140} at={0.35} t={t} style={{ color: "#fff", textShadow: "none" }} /></Stack>}
    </div>
  );
};

const Steps: Scene = ({ m, cues, t, dur }) => {
  const items = (m.items ?? []).slice(0, 4);
  const pitch = Math.min(190, 500 / Math.max(1, items.length));
  const h = pitch - 22;
  return (
    <div style={{ position: "absolute", inset: 0, perspective: 1600, opacity: leaving(t, dur) }}>
      {items.map((item, i) => {
        const start = cueTime(cues, i, items.length, dur);
        const k = ramp(t, start, 0.5);
        return (
          <div key={i} style={{ position: "absolute", left: 90, top: 930 + i * pitch, width: 900, height: h, borderRadius: 30, background: SLATE, boxShadow: "inset 0 0 0 2px rgba(255,255,255,.18)", opacity: clamp(k * 2), transform: `translateY(${(1 - k) * 90}px) rotateY(${mix(18, i % 2 ? -4 : 4, k)}deg)`, display: "flex", alignItems: "center", gap: 34, paddingLeft: 40 }}>
            <Script text={String(i + 1)} size={h * 0.98} at={start} t={t} style={{ marginTop: -h * 0.06 }} />
            <Line text={item} font="tight" size={Math.min(74, h * 0.46)} width={800 - h * 0.6} at={start + 0.08} t={t} />
          </div>
        );
      })}
    </div>
  );
};

const Compare: Scene = ({ m, cues, t, dur }) => (
  <div style={{ position: "absolute", inset: 0, opacity: leaving(t, dur) }}>
    {(m.items ?? []).slice(0, 2).map((item, i) => {
      const start = cueTime(cues, i, 2, dur);
      const strike = i ? 0 : ramp(t, Math.max(start + 0.45, cueTime(cues, 1, 2, dur) - 0.1), 0.35);
      return (
        <Stack key={i} y={i ? 1130 : 930}>
          <div style={{ position: "relative" }}>
            {i ? <Script text={item} size={230} at={start} t={t} />
              : <Line text={upper(item)} font="anton" size={150} width={860} at={start} t={t} letters color="rgba(255,255,255,.7)" style={{ lineHeight: 1.2 }} />}
            {!i && <div style={{ position: "absolute", left: -20, right: -20, top: "50%", height: 14, borderRadius: 7, background: RED, transform: `scaleX(${strike}) rotate(-2deg)`, transformOrigin: "0 50%" }} />}
          </div>
        </Stack>
      );
    })}
  </div>
);

const Radar: Scene = ({ m, cues, t, dur }) => {
  const items = (m.items ?? []).slice(0, 4);
  const top = m.title ? 470 : 350;
  return (
    <div style={{ position: "absolute", inset: 0, opacity: leaving(t, dur) }}>
      <Stack y={290}><Script text={m.title} size={150} at={0.03} t={t} /></Stack>
      {items.map((item, i) => {
        const w = Math.min(480, textWidth(item, "tight", 58) + 90);
        const start = cueTime(cues, i, items.length, dur);
        const middle = items.length === 1 ? 540 : i % 2 ? 785 : 295;
        const gold = i % 2 === 0;
        return (
          <div key={i} style={{ position: "absolute", left: clamp(middle - w / 2, 40, 1040 - w), top: top + Math.floor(i / 2) * 150 + (i % 2) * 46, width: w, height: 118, borderRadius: 26, display: "grid", placeItems: "center", background: gold ? GOLD : "#fff", boxShadow: "0 24px 50px rgba(0,0,0,.35)", transform: `rotate(${gold ? -4 : 3}deg) scale(${pop(t, start)})` }}>
            <Line text={item} font="tight" size={58} width={w - 60} color={BLACK} />
          </div>
        );
      })}
    </div>
  );
};

const Follow: Scene = ({ m, cues, t, dur }) => {
  const b = pressing(t, cues, dur, m.button || "Subscribe");
  const k = ramp(t, 0.02, 0.5);
  return (
    <div style={{ position: "absolute", inset: 0, opacity: leaving(t, dur) }}>
      <Stack y={290}><Script text={m.title && upper(m.title) !== upper(m.button) ? m.title : "More videos like this"} size={130} at={0.03} t={t} /></Stack>
      <div style={{ position: "absolute", left: 130, top: 460, width: 820, height: 190, borderRadius: 95, background: b.pressed ? "#fff" : GOLD, display: "flex", alignItems: "center", justifyContent: "center", gap: 24, opacity: clamp(k * 2), transform: `translateY(${(1 - k) * 80}px) scale(${b.squeeze})`, boxShadow: "0 0 80px rgba(255,195,40,.45), 0 26px 60px rgba(0,0,0,.35)" }}>
        {b.pressed && <Tick size={84} color={BLACK} draw={b.draw} />}
        <Line text={upper(b.label)} font="anton" size={124} width={620} color={BLACK} style={{ lineHeight: 1.2 }} />
      </div>
      <Pointer size={110} style={{ left: mix(1000, 790, b.travel), top: mix(930, 575, b.travel), opacity: clamp(b.travel * 4), transform: `scale(${b.squeeze})` }} />
    </div>
  );
};

export const marigold: StyleDef = {
  ground: "#050506",
  raw: 0,
  shot: (m, p, aspect) => closeShot(m, p, aspect, FRAME),
  roomFollows: true,
  Room: ({ time: _time, bad, ...room }) => (
    <FollowingRoom {...room}>
      <AbsoluteFill style={{ background: "linear-gradient(180deg, rgba(10,8,4,.30), transparent 40%)" }} />
      {bad > 0 && <AbsoluteFill style={{ opacity: bad, background: "radial-gradient(ellipse 90% 60% at 50% 35%, rgba(236,30,44,.45), transparent 85%)" }} />}
    </FollowingRoom>
  ),
  Stage: () => <AbsoluteFill style={{ background: "radial-gradient(ellipse 90% 50% at 50% 100%, rgba(255,255,255,.07), transparent), repeating-linear-gradient(90deg, #0d0d0f 0 2px, #050506 2px 14px)" }} />,
  frame: FRAME,
  frameStyle: { shadow: "0 0 90px rgba(255,255,255,.10), 0 50px 90px rgba(0,0,0,.8)", ring: "inset 0 0 0 4px rgba(255,255,255,.55)" },
  tilt: (k) => `rotateY(${mix(-7, 5, k)}deg) rotateZ(-1deg)`,
  behind: { headline: HeadlineBehind, list: List, card: Card, number: Figure, steps: Steps, compare: Compare, radar: Radar, follow: Follow },
  front: { headline: HeadlineFront },
  Overlay: () => <AbsoluteFill style={{ background: "linear-gradient(180deg, transparent 50%, rgba(5,5,6,.45) 68%, rgba(4,4,5,.92) 100%)" }} />,
};
