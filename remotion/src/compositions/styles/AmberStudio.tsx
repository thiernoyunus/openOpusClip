import React from "react";
import { AbsoluteFill } from "remotion";
import { clamp, closeShot, cueTime, fitText, listAbove, mix, ramp, textWidth, type Frame } from "../../lib/editingStyle";
import { Cross, FollowingRoom, Line, Pointer, Stack, Tick, leaving, pop, pressing, shake, upper, type Scene, type StyleDef } from "./kit";

/**
 * The "Amber Studio" editing style: a warm lamp-lit room, a small white line and
 * one glowing orange word on the chest, dark glass pills. For the full scenes the
 * room goes dark and the speaker sits in an orange ring.
 *
 * The look follows the Amber Studio theme of AI Video Library
 * (github.com/Aaryan6/ai-video-library), MIT License, Copyright (c) 2026
 * Aaryan6. See THIRD_PARTY_NOTICES.md.
 */

const AMBER = "#ff8a1f";
const RED = "#ff4530";
const GLASS = "linear-gradient(120deg, rgba(58,40,26,.92), rgba(20,13,9,.95))";
const EDGE = "inset 0 0 0 2px rgba(255,178,104,.34), 0 20px 50px rgba(0,0,0,.45)";
const RING: Frame = { x: 220, y: 250, w: 640, h: 640, r: 320, top: 335, head: 400 };

/** The orange word, leaning forward. */
const Punch: React.FC<{ text?: string; y: number; at: number; t: number; size?: number; bad?: boolean; on: number }> = ({ text, y, at, t, size = 136, bad, on }) => (
  <Stack y={y} opacity={on}>
    <Line
      text={upper(text)} font="black" size={size} width={900} at={at} t={t} color={bad ? RED : AMBER}
      style={{ transform: "skewX(-9deg)", lineHeight: 1, textShadow: bad ? "0 0 34px rgba(255,60,40,.6)" : "0 0 34px rgba(255,130,20,.55), 0 4px 14px rgba(40,14,0,.5)" }}
    />
  </Stack>
);
const Small: React.FC<{ text?: string; y: number; t: number; on: number; size?: number }> = ({ text, y, t, on, size = 62 }) => (
  <Stack y={y} opacity={on}>
    <Line text={text} font="inter" size={size} width={900} at={0.05} t={t} style={{ textShadow: "0 3px 16px rgba(0,0,0,.65)" }} />
  </Stack>
);

const Pill: React.FC<React.PropsWithChildren<{ x: number; y: number; w: number; h: number; k: number; from?: number; lit?: boolean }>> = ({ x, y, w, h, k, from = -160, lit, children }) => (
  <div
    style={{
      position: "absolute", left: x, top: y, width: w, height: h, borderRadius: h / 2, background: GLASS, opacity: clamp(k * 1.5), transform: `translateX(${(1 - k) * from}px)`,
      boxShadow: lit ? `inset 0 0 0 3px ${AMBER}, 0 0 44px rgba(255,130,20,.45)` : EDGE, display: "flex", alignItems: "center",
    }}
  >
    {children}
  </div>
);
const Dot: React.FC<{ size: number; k: number; bad?: boolean; children?: React.ReactNode }> = ({ size, k, bad, children }) => (
  <div style={{ width: size, height: size, margin: `0 ${size * 0.26}px`, flex: "none", borderRadius: "50%", background: bad ? RED : `linear-gradient(160deg, #ffb357, ${AMBER})`, display: "grid", placeItems: "center", transform: `scale(${k})`, color: "#1a0d04" }}>
    {children}
  </div>
);

const HeadlineBehind: Scene = ({ m, t, dur }) => {
  if (!m.behind) return null;
  const f = fitText(upper(m.title), "black", { w: 1000, h: 300 });
  return (
    <div style={{ position: "absolute", left: 40, top: 478 - f.h * 0.82, width: 1000, opacity: leaving(t, dur) }}>
      <Line
        text={upper(m.title)} font="black" size={f.size} width={9999} at={0.05} t={t} color={AMBER}
        style={{ lineHeight: 0.8, textAlign: "center", transform: `scaleX(${f.stretch}) skewX(-7deg)`, transformOrigin: "0 100%", width: 1000 / f.stretch, textShadow: "0 0 50px rgba(255,130,20,.5)" }}
      />
    </div>
  );
};
const HeadlineFront: Scene = ({ m, cues, t, dur, chest }) => {
  const on = leaving(t, dur);
  if (m.behind || !m.accent) return <Punch text={m.behind ? m.accent : m.title} y={chest + 60} at={m.behind ? cueTime(cues, 0, 1, dur) : 0.05} t={t} on={on} bad={m.tone === "bad"} />;
  return (
    <>
      <Small text={m.title} y={chest} t={t} on={on} />
      <Punch text={m.accent} y={chest + 84} at={cueTime(cues, 0, 1, dur)} t={t} on={on} bad={m.tone === "bad"} />
    </>
  );
};

const List: Scene = ({ m, cues, t, dur, aspect }) => {
  const items = (m.items ?? []).slice(0, 4);
  const above = listAbove(aspect);
  const w = above ? 760 : 540;
  const x = above ? 160 : 40;
  const y = above ? 1050 : 520;
  const pitch = above ? 100 : 140;
  const h = above ? 86 : 112;
  return (
    <div style={{ position: "absolute", inset: 0, opacity: leaving(t, dur) }}>
      <Stack y={above ? 930 : 300} x={above ? 0 : 52} w={above ? 1000 : 976} align={above ? "center" : "flex-start"}>
        <Line text={upper(m.title)} font="black" size={above ? 84 : 112} width={940} at={0.05} t={t} color={AMBER} style={{ transform: "skewX(-9deg)", textShadow: "0 0 34px rgba(255,130,20,.5)" }} />
      </Stack>
      {items.map((item, i) => {
        const start = cueTime(cues, i, items.length, dur);
        const draw = ramp(t, start + 0.15, 0.3);
        return (
          <Pill key={i} x={x} y={y + i * pitch} w={w} h={h} k={ramp(t, start, 0.5)} lit={i === items.length - 1 || t < cueTime(cues, i + 1, items.length, dur)}>
            <Dot size={h * 0.58} k={pop(t, start + 0.1)} bad={m.tone === "bad"}>{m.tone === "bad" ? <Cross size={34} /> : <Tick size={38} color="#1a0d04" draw={draw} />}</Dot>
            <Line text={item} font="inter" size={50} width={w - h - 40} />
          </Pill>
        );
      })}
    </div>
  );
};

const Card: Scene = ({ m, cues, t, dur }) => {
  const k = ramp(t, 0.05, 0.55);
  const turn = cueTime(cues, 0, 1, dur);
  const bad = m.tone === "bad" && t >= turn;
  const pill = m.button || m.accent;
  const color = bad ? RED : AMBER;
  const h = 200 + (m.detail ? 64 : 0) + (pill ? 128 : 0);
  return (
    <div style={{ position: "absolute", inset: 0, perspective: 1500, opacity: clamp(k * 1.5) * leaving(t, dur) }}>
      <div
        style={{
          position: "absolute", left: 90, top: 300 + (392 - h) / 2, width: 900, height: h, borderRadius: 48, background: GLASS, boxShadow: `inset 0 0 0 3px ${bad ? RED : "rgba(255,160,70,.7)"}, 0 0 80px rgba(255,120,20,.28), 0 40px 90px rgba(0,0,0,.5)`,
          transform: `translate(${m.tone === "bad" ? shake(t, turn) : 0}px, ${(1 - k) * 120}px) rotateX(${(1 - k) * 26}deg) rotateY(${mix(5, -4, clamp(t / dur))}deg)`,
          display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 10,
        }}
      >
        <Line text={m.title} font="black" size={104} width={800} at={0.15} t={t} />
        <Line text={m.detail} font="inter" size={46} width={800} color="rgba(255,226,196,.8)" />
        {pill && (
          <div style={{ marginTop: 14, height: 100, padding: "0 40px 0 26px", borderRadius: 50, display: "flex", alignItems: "center", gap: 16, background: color, transform: `scale(${pop(t, turn)})`, boxShadow: `0 0 50px ${bad ? "rgba(255,60,40,.5)" : "rgba(255,130,20,.5)"}` }}>
            {bad ? <Cross size={46} /> : <Tick size={50} color="#1a0d04" draw={ramp(t, turn + 0.12, 0.3)} />}
            <Line text={upper(pill)} font="black" size={58} width={600} color={bad ? "#fff" : "#1a0d04"} />
          </div>
        )}
      </div>
    </div>
  );
};

const Figure: Scene = ({ m, t, dur }) => {
  const on = leaving(t, dur);
  const bad = m.tone === "bad";
  return (
    <>
      <Punch text={m.value || m.title} y={950} at={0.05} t={t} size={300} bad={bad} on={on} />
      {m.value && <Small text={m.title} y={1280} t={t - 0.3} on={on} size={76} />}
    </>
  );
};

const Steps: Scene = ({ m, cues, t, dur }) => {
  const items = (m.items ?? []).slice(0, 4);
  const pitch = Math.min(165, 490 / Math.max(1, items.length));
  const h = Math.min(132, pitch - 22);
  return (
    <div style={{ position: "absolute", inset: 0, opacity: leaving(t, dur) }}>
      {items.map((item, i) => {
        const start = cueTime(cues, i, items.length, dur);
        const next = i + 1 < items.length ? ramp(t, cueTime(cues, i + 1, items.length, dur) - 0.18, 0.3) : 0;
        return (
          <React.Fragment key={i}>
            <div style={{ position: "absolute", left: 130 + h / 2 - 3, top: 950 + i * pitch + h, width: 6, height: (pitch - h) * next, background: AMBER }} />
            <Pill x={130} y={950 + i * pitch} w={820} h={h} k={ramp(t, start, 0.5)} from={200} lit={t < (i + 1 < items.length ? cueTime(cues, i + 1, items.length, dur) : dur)}>
              <Dot size={h * 0.64} k={pop(t, start + 0.08)}><Line text={String(i + 1)} font="black" size={h * 0.4} width={90} color="#1a0d04" /></Dot>
              <Line text={item} font="inter" size={h * 0.46} width={800 - h - 40} />
            </Pill>
          </React.Fragment>
        );
      })}
    </div>
  );
};

const Compare: Scene = ({ m, cues, t, dur }) => (
  <div style={{ position: "absolute", inset: 0, opacity: leaving(t, dur) }}>
    {(m.items ?? []).slice(0, 2).map((item, i) => {
      const start = cueTime(cues, i, 2, dur);
      const mark = ramp(t, start + 0.25, 0.3);
      return (
        <Pill key={i} x={90} y={950 + i * 200} w={900} h={172} k={ramp(t, start, 0.5)} from={i ? 260 : -260} lit={i === 1}>
          <Dot size={104} k={pop(t, start + 0.2)} bad={!i}>{i ? <Tick size={64} color="#1a0d04" draw={mark} /> : <Cross size={56} />}</Dot>
          <Line text={upper(item)} font="black" size={84} width={690} color={i ? "#fff" : "rgba(255,255,255,.62)"} style={{ transform: "skewX(-7deg)" }} />
        </Pill>
      );
    })}
  </div>
);

// Pills on an orbit around the ring, clear of the face.
const SPOTS = [{ x: 225, y: 330 }, { x: 860, y: 440 }, { x: 225, y: 830 }, { x: 860, y: 900 }];
const Orbit: Scene = ({ m, cues, t, dur }) => {
  const items = (m.items ?? []).slice(0, 4);
  return (
    <div style={{ position: "absolute", inset: 0, opacity: leaving(t, dur) }}>
      <svg width={1080} height={1920} style={{ position: "absolute", left: 0, top: 0 }} fill="none">
        {[410, 510].map((r, i) => <circle key={r} cx={540} cy={570} r={r * mix(0.8, 1, ramp(t, 0, 0.7))} stroke={AMBER} strokeOpacity={0.3 - i * 0.12} strokeWidth={2} strokeDasharray="4 14" transform={`rotate(${t * (i ? -9 : 12)} 540 570)`} />)}
        {items.map((_, i) => {
          const k = ramp(t, cueTime(cues, i, items.length, dur), 0.4);
          return <line key={i} x1={540} y1={570} x2={mix(540, SPOTS[i].x, k)} y2={mix(570, SPOTS[i].y, k)} stroke={AMBER} strokeOpacity={0.6} strokeWidth={3} />;
        })}
      </svg>
      <Stack y={1030}><Line text={upper(m.title)} font="black" size={120} width={900} at={0.05} t={t} color={AMBER} style={{ transform: "skewX(-9deg)", textShadow: "0 0 34px rgba(255,130,20,.5)" }} /></Stack>
    </div>
  );
};
const OrbitPills: Scene = ({ m, cues, t, dur }) => {
  const items = (m.items ?? []).slice(0, 4);
  return (
    <div style={{ position: "absolute", inset: 0, opacity: leaving(t, dur) }}>
      {items.map((item, i) => {
        const w = Math.min(390, textWidth(item, "inter", 46) + 124);
        const s = SPOTS[i];
        const start = cueTime(cues, i, items.length, dur);
        return (
          <div key={i} style={{ position: "absolute", inset: 0, transformOrigin: `${s.x}px ${s.y}px`, transform: `translateY(${Math.sin(t * 1.6 + i * 2) * 7}px) scale(${pop(t, start)})` }}>
            <Pill x={clamp(s.x - w / 2, 30, 1050 - w)} y={s.y - 46} w={w} h={92} k={1} lit>
              <Dot size={48} k={1}><Tick size={30} color="#1a0d04" /></Dot>
              <Line text={item} font="inter" size={46} width={w - 100} />
            </Pill>
          </div>
        );
      })}
    </div>
  );
};

const Follow: Scene = ({ m, cues, t, dur }) => {
  const k = ramp(t, 0.05, 0.5);
  const b = pressing(t, cues, dur, m.button || "Subscribe");
  return (
    <div style={{ position: "absolute", inset: 0, opacity: clamp(k * 1.5) * leaving(t, dur), transform: `translateY(${(1 - k) * -120}px)` }}>
      <Stack y={330}><Line text={m.title && upper(m.title) !== upper(m.button) ? m.title : "More videos like this"} font="inter" size={68} width={920} at={0.05} t={t} style={{ textShadow: "0 3px 16px rgba(0,0,0,.6)" }} /></Stack>
      <div
        style={{
          position: "absolute", left: 140, top: 450, width: 800, height: 170, borderRadius: 85, display: "flex", alignItems: "center", justifyContent: "center", gap: 22, transform: `scale(${b.squeeze})`,
          background: b.pressed ? GLASS : `linear-gradient(160deg, #ffab4a, ${AMBER})`, boxShadow: b.pressed ? `inset 0 0 0 4px ${AMBER}, 0 0 70px rgba(255,130,20,.5)` : "0 0 70px rgba(255,130,20,.55)",
        }}
      >
        {b.pressed && <Tick size={78} color={AMBER} draw={b.draw} />}
        <Line text={upper(b.label)} font="black" size={96} width={620} color={b.pressed ? "#fff" : "#1a0d04"} style={{ transform: "skewX(-7deg)" }} />
      </div>
      {b.ring > 0 && b.ring < 1 && <div style={{ position: "absolute", left: 140 - b.ring * 60, top: 450 - b.ring * 60, width: 800 + b.ring * 120, height: 170 + b.ring * 120, borderRadius: 200, border: `5px solid ${AMBER}`, opacity: 1 - b.ring }} />}
      <Pointer size={110} style={{ left: mix(1000, 770, b.travel), top: mix(900, 545, b.travel), opacity: clamp(b.travel * 4), transform: `scale(${b.squeeze})` }} />
    </div>
  );
};

const Stage: StyleDef["Stage"] = ({ time, bad }) => (
  <AbsoluteFill
    style={{
      background: `radial-gradient(ellipse 70% 38% at 50% 30%, rgba(${bad > 0.5 ? "220,50,20" : "226,110,20"},.34), transparent 75%), radial-gradient(ellipse 90% 34% at ${8 + 10 * Math.sin(time * 0.5)}% 0%, rgba(255,140,40,.40), transparent 70%), #0d0906`,
    }}
  />
);

export const amberStudio: StyleDef = {
  ground: "#0d0906",
  raw: 0,
  shot: (m, p, aspect) => closeShot(m, p, aspect, RING, ["radar"]),
  roomFollows: true,
  Room: ({ time, ...room }) => (
    <FollowingRoom {...room}>
      <AbsoluteFill style={{ background: `radial-gradient(ellipse 80% 40% at ${4 + 8 * Math.sin(time * 0.35)}% 6%, rgba(255,150,50,.38), transparent 72%), linear-gradient(180deg, rgba(26,12,4,.34), rgba(26,12,4,.05) 34%, rgba(20,9,3,.62) 100%)` }} />
    </FollowingRoom>
  ),
  Stage,
  frame: RING,
  frameStyle: { shadow: "0 0 110px rgba(255,130,20,.45)", ring: `inset 0 0 0 7px ${AMBER}` },
  behind: { headline: HeadlineBehind, list: List, card: Card, number: Figure, steps: Steps, compare: Compare, radar: Orbit, follow: Follow },
  front: { headline: HeadlineFront, radar: OrbitPills },
  Overlay: () => <AbsoluteFill style={{ background: "linear-gradient(180deg, transparent 48%, rgba(20,8,2,.42) 66%, rgba(16,6,1,.88) 100%)" }} />,
};
