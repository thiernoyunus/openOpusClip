import React from "react";
import { AbsoluteFill } from "remotion";
import { clamp, closeShot, cueTime, fitText, listAbove, mix, ramp, textWidth, type Frame } from "../../lib/editingStyle";
import { Cross, FollowingRoom, Line, Pointer, Stack, Tick, leaving, pop, pressing, shake, upper, type Scene, type StyleDef } from "./kit";

/**
 * The "Crimson Noir" editing style: a dark cinema frame, thin white lines that
 * set up one heavy glowing word, letters that flash in crimson. Full scenes cut
 * to a bright white room with the speaker on a curved screen.
 *
 * The look follows the Crimson Noir theme of AI Video Library
 * (github.com/Aaryan6/ai-video-library), MIT License, Copyright (c) 2026
 * Aaryan6. See THIRD_PARTY_NOTICES.md.
 */

const RED = "#e8152e";
const PAPER = "#fbfaf8";
const BLACK = "#141416";
const SCREEN: Frame = { x: 60, y: 850, w: 960, h: 580, r: 22, top: 912, head: 350 };
const GLOW = "0 0 30px rgba(255,255,255,.55), 0 0 90px rgba(255,255,255,.25)";
const DARK = "0 4px 26px rgba(0,0,0,.7)";

const Hero: React.FC<{ text?: string; y: number; at: number; t: number; size?: number; bad?: boolean; on: number }> = ({ text, y, at, t, size = 172, bad, on }) => (
  <Stack y={y} opacity={on}>
    <Line text={upper(text)} font="black" size={size} width={960} at={at} t={t} letters flash={RED} color={bad ? "#ff2a42" : "#fff"} style={{ lineHeight: 1, textShadow: bad ? "0 0 40px rgba(232,21,46,.75)" : GLOW }} />
  </Stack>
);

const HeadlineBehind: Scene = ({ m, t, dur }) => {
  if (!m.behind) return null;
  const s = upper(m.title);
  const f = fitText(s, "black", { w: 1040, h: 400 }, 0.5, 1.1);
  return (
    <div style={{ position: "absolute", left: 20, top: 480 + f.h * 0.25 - f.size * 0.764, width: 1040, opacity: leaving(t, dur), transform: `scale(${mix(1.06, 1, ramp(t, 0, 0.9))})` }}>
      <Line
        text={s} font="black" size={f.size} width={9999} at={0.03} t={t} letters flash={RED}
        style={{ lineHeight: 0.8, transform: `scaleX(${f.stretch})`, transformOrigin: "0 100%", width: 1040 / f.stretch, textAlign: "center", textShadow: GLOW }}
      />
    </div>
  );
};
const HeadlineFront: Scene = ({ m, cues, t, dur, chest }) => {
  const on = leaving(t, dur);
  const bad = m.tone === "bad";
  if (m.behind || !m.accent) return <Hero text={m.behind ? m.accent : m.title} y={chest + 50} at={m.behind ? cueTime(cues, 0, 1, dur) : 0.05} t={t} on={on} bad={bad} />;
  return (
    <>
      <Stack y={chest} opacity={on}><Line text={m.title} font="thin" size={72} width={940} at={0.03} t={t} flash="#ff8b98" style={{ textShadow: DARK }} /></Stack>
      <Hero text={m.accent} y={chest + 88} at={cueTime(cues, 0, 1, dur)} t={t} on={on} bad={bad} />
    </>
  );
};

const List: Scene = ({ m, cues, t, dur, aspect }) => {
  const items = (m.items ?? []).slice(0, 4);
  const above = listAbove(aspect);
  const color = above ? BLACK : "#fff";
  const y = above ? 440 : 560;
  const pitch = above ? 96 : 150;
  return (
    <div style={{ position: "absolute", inset: 0, opacity: leaving(t, dur) }}>
      <Stack y={above ? 290 : 330} x={56} w={970} align="flex-start"><Line text={upper(m.title)} font="black" size={130} width={960} at={0.03} t={t} letters flash={RED} color={above ? RED : "#fff"} style={{ textShadow: above ? undefined : GLOW }} /></Stack>
      {items.map((item, i) => {
        const start = cueTime(cues, i, items.length, dur);
        const k = ramp(t, start, 0.45);
        return (
          <div key={i} style={{ position: "absolute", left: 56, top: y + i * pitch, height: pitch - 20, display: "flex", alignItems: "center", gap: 26 }}>
            <div style={{ width: 12, height: (pitch - 40) * k, background: RED, boxShadow: "0 0 26px rgba(232,21,46,.8)" }} />
            <Line text={item} font="inter" size={64} width={above ? 860 : 490} at={start} t={t} flash={RED} color={color} style={{ fontWeight: 700, textShadow: above ? undefined : DARK }} />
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
  const pill = m.button || m.accent;
  const h = 200 + (m.detail ? 66 : 0) + (pill ? 128 : 0);
  return (
    <div style={{ position: "absolute", inset: 0, perspective: 1300, opacity: clamp(k * 2) * leaving(t, dur) }}>
      <div
        style={{
          position: "absolute", left: 90, top: 296 + (394 - h) / 2, width: 900, height: h, background: PAPER, borderRadius: 18, boxShadow: "0 0 90px rgba(255,255,255,.22), 0 50px 90px rgba(0,0,0,.6)",
          transform: `translateX(${bad ? shake(t, turn) : 0}px) rotateX(${(1 - k) * -40}deg) rotateY(${mix(-6, 4, clamp(t / dur))}deg) scale(${mix(1.15, 1, k)})`,
          display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 8,
        }}
      >
        <Line text={m.title} font="black" size={112} width={800} at={0.12} t={t} letters color={RED} />
        <Line text={m.detail} font="inter" size={46} width={800} color="rgba(20,20,22,.66)" style={{ fontWeight: 450 }} />
        {pill && (
          <div style={{ marginTop: 14, height: 96, padding: "0 38px 0 26px", borderRadius: 10, display: "flex", alignItems: "center", gap: 16, background: bad ? RED : BLACK, transform: `scale(${pop(t, turn)})` }}>
            {bad ? <Cross size={44} /> : <Tick size={48} color="#fff" draw={ramp(t, turn + 0.12, 0.3)} />}
            <Line text={upper(pill)} font="black" size={58} width={620} />
          </div>
        )}
      </div>
    </div>
  );
};

// The white room: everything stands above the curved screen.
const Figure: Scene = ({ m, t, dur }) => {
  const f = fitText(upper(m.value || m.title), "black", { w: 960, h: 360 }, 0.7, 1.05);
  return (
    <div style={{ position: "absolute", inset: 0, opacity: leaving(t, dur) }}>
      <Stack y={300 + (360 - f.h) / 2}><Line text={upper(m.value || m.title)} font="black" size={f.size} width={9999} at={0.03} t={t} letters color={RED} style={{ lineHeight: 0.8, transform: `scaleX(${f.stretch}) scale(${mix(1.12, 1, ramp(t, 0, 0.8))})` }} /></Stack>
      {m.value && <Stack y={704}><Line text={m.title} font="inter" size={84} width={940} at={0.35} t={t} color={BLACK} style={{ fontWeight: 700 }} /></Stack>}
    </div>
  );
};

const Steps: Scene = ({ m, cues, t, dur }) => {
  const items = (m.items ?? []).slice(0, 4);
  const pitch = Math.min(200, 530 / Math.max(1, items.length));
  return (
    <div style={{ position: "absolute", inset: 0, opacity: leaving(t, dur) }}>
      {items.map((item, i) => {
        const start = cueTime(cues, i, items.length, dur);
        const live = t < (i + 1 < items.length ? cueTime(cues, i + 1, items.length, dur) : dur);
        const size = Math.min(104, pitch * 0.62);
        return (
          <div key={i} style={{ position: "absolute", left: 76, right: 60, top: 290 + (530 - items.length * pitch) / 2 + i * pitch, height: pitch, display: "flex", alignItems: "center", gap: 36 }}>
            <div style={{ width: size * 0.95 }}><Line text={String(i + 1)} font="black" size={size * 1.4} width={200} at={start} t={t} color={RED} style={{ lineHeight: 1 }} /></div>
            <Line text={item} font="black" size={size} width={900 - size} at={start + 0.08} t={t} letters flash={RED} color={live ? BLACK : "#a4a2a0"} />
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
      const strike = i ? 0 : ramp(t, Math.max(start + 0.5, cueTime(cues, 1, 2, dur) - 0.1), 0.35);
      const w = Math.min(900, textWidth(upper(item), "black", i ? 170 : 116));
      return (
        <Stack key={i} y={i ? 560 : 340}>
          <div style={{ position: "relative" }}>
            <Line text={upper(item)} font="black" size={i ? 170 : 116} width={900} at={start} t={t} letters flash={RED} color={i ? RED : "#8d8b89"} style={{ lineHeight: 1.1 }} />
            <div style={{ position: "absolute", left: -14, top: "52%", width: (w + 28) * strike, height: 12, background: BLACK }} />
          </div>
        </Stack>
      );
    })}
  </div>
);

const Radar: Scene = ({ m, cues, t, dur }) => {
  const items = (m.items ?? []).slice(0, 4);
  const top = m.title ? 470 : 330;
  return (
    <div style={{ position: "absolute", inset: 0, opacity: leaving(t, dur) }}>
      <div style={{ position: "absolute", left: 540 - 520, top: 1000 - 520, width: 1040, height: 1040, borderRadius: "50%", background: "radial-gradient(circle, rgba(232,21,46,.6), rgba(232,21,46,.16) 50%, transparent 68%)", transform: `scale(${mix(0.6, 1, ramp(t, 0, 0.8)) + 0.03 * Math.sin(t * 3)})` }} />
      <Stack y={300}><Line text={m.title} font="thin" size={96} width={940} at={0.03} t={t} flash="#ff8b98" style={{ textShadow: DARK }} /></Stack>
      {items.map((item, i) => {
        const wide = items.length < 3; // two names get a line each
        return (
          <Stack key={i} y={top + (wide ? i * 160 : Math.floor(i / 2) * 140)} x={wide ? 0 : (i % 2) * 540} w={wide ? 1080 : 540}>
            <Line text={upper(item)} font="black" size={wide ? 124 : 80} width={wide ? 960 : 480} at={cueTime(cues, i, items.length, dur)} t={t} letters flash={RED} style={{ textShadow: GLOW }} />
          </Stack>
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
      <Stack y={320}><Line text={m.title && upper(m.title) !== upper(m.button) ? m.title : "More videos like this"} font="thin" size={76} width={940} at={0.03} t={t} flash="#ff8b98" style={{ textShadow: DARK }} /></Stack>
      <div style={{ position: "absolute", left: 110, top: 450, width: 860, height: 190, borderRadius: 18, background: b.pressed ? PAPER : RED, display: "flex", alignItems: "center", justifyContent: "center", gap: 22, opacity: clamp(k * 2), transform: `scale(${b.squeeze * mix(1.2, 1, k)})`, boxShadow: b.pressed ? "0 0 90px rgba(255,255,255,.35)" : "0 0 90px rgba(232,21,46,.6)" }}>
        {b.pressed && <Tick size={84} color={RED} draw={b.draw} />}
        <Line text={upper(b.label)} font="black" size={112} width={680} color={b.pressed ? BLACK : "#fff"} />
      </div>
      <Pointer size={110} style={{ left: mix(1000, 800, b.travel), top: mix(930, 560, b.travel), opacity: clamp(b.travel * 4), transform: `scale(${b.squeeze})` }} />
    </div>
  );
};

export const crimsonNoir: StyleDef = {
  ground: "#0b0b0d",
  raw: 0,
  shot: (m, p, aspect) => closeShot(m, p, aspect, SCREEN),
  roomFollows: true,
  Room: ({ time, bad, ...room }) => (
    <FollowingRoom {...room}>
      <AbsoluteFill style={{ background: `radial-gradient(ellipse 46% 26% at ${92 + 3 * Math.sin(time * 0.4)}% 20%, rgba(255,176,110,.34), transparent 75%), linear-gradient(180deg, rgba(4,5,8,.5), transparent 30%, rgba(4,5,8,.35))` }} />
      {bad > 0 && <AbsoluteFill style={{ opacity: bad, background: "radial-gradient(ellipse 90% 60% at 50% 40%, rgba(232,21,46,.34), transparent 80%)" }} />}
    </FollowingRoom>
  ),
  // The first ellipse is the screen's shadow on the floor.
  Stage: () => <AbsoluteFill style={{ background: `radial-gradient(ellipse 40% 2.2% at 50% 75.6%, rgba(20,16,14,.42), transparent), radial-gradient(ellipse 80% 60% at 50% 45%, ${PAPER} 50%, #e4e1dc 100%)` }} />,
  frame: SCREEN,
  frameStyle: { shadow: "none", ring: "none" },
  // The screen bends towards us: the room's white bites into its top and its foot.
  FrameOver: () => (
    <>
      <div style={{ position: "absolute", left: "2%", width: "96%", top: -46, height: 84, borderRadius: "50%", background: PAPER }} />
      <div style={{ position: "absolute", left: "2%", width: "96%", bottom: -46, height: 84, borderRadius: "50%", background: PAPER }} />
    </>
  ),
  behind: { headline: HeadlineBehind, list: List, card: Card, number: Figure, steps: Steps, compare: Compare, radar: Radar, follow: Follow },
  front: { headline: HeadlineFront },
  Overlay: () => <AbsoluteFill style={{ background: "linear-gradient(180deg, transparent 50%, rgba(8,8,10,.55) 70%, rgba(6,6,8,.96) 100%), radial-gradient(ellipse 90% 75% at 50% 42%, transparent 55%, rgba(4,4,6,.55))" }} />,
};
