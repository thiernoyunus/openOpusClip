import React from "react";
import { AbsoluteFill, Sequence, useCurrentFrame, useVideoConfig } from "remotion";
import { Audio, Video } from "@remotion/media";
import type { EditingLook, FramingConfig } from "../lib/types";
import { placedClips } from "../lib/edl";
import { PREMOUNT_FRAMES, useNearPlayhead } from "../lib/nearPlayhead";
import {
  STAGE_H, STAGE_W, clamp, cueTime, inOut, mix, mixShot, momentAt, placeMoments, ramp, rawShot, shotBox, smooth, type PlacedMoment, type Shot,
} from "../lib/editingStyle";
import { at, leaving, type StyleDef } from "./styles/kit";
import { editorialGrid } from "./styles/EditorialGrid";
import { amberStudio } from "./styles/AmberStudio";
import { tealDusk } from "./styles/TealDusk";
import { crimsonNoir } from "./styles/CrimsonNoir";
import { marigold } from "./styles/Marigold";

const STYLES: Record<EditingLook["style"], StyleDef> = {
  "editorial-grid": editorialGrid, "amber-studio": amberStudio, "teal-dusk": tealDusk, "crimson-noir": crimsonNoir, marigold,
};

/** A file that lies next to the clip's source video. */
const besideSource = (src: string, file: string) => src.replace(/[^/]*$/, "") + encodeURIComponent(file);

/**
 * A video in an editing style: the room, the graphics behind the speaker, the
 * speaker cut out of their recording, and the graphics in front. How each of
 * those looks is in styles/; the timing and the camera are here.
 */
export const StyledVideo: React.FC<{ src: string; framing: FramingConfig; look: EditingLook }> = ({ src, framing, look }) => {
  const frame = useCurrentFrame();
  const { fps, width, height } = useVideoConfig();
  const isNear = useNearPlayhead();
  const def = STYLES[look.style] ?? editorialGrid;
  const { raw, frame: card, Room, Stage, Overlay } = def;
  const clips = React.useMemo(() => placedClips(framing, fps), [framing, fps]);
  const placed: PlacedMoment[] = React.useMemo(() => placeMoments(framing, look, fps), [framing, look, fps]);

  const time = frame / fps;
  const { now, since, before } = momentAt(placed, frame);
  const t = (frame - since) / fps;
  const dur = now ? (now.to - now.from) / fps : 1;

  // The speaker eases from the last moment's place to this one's, then drifts in.
  const person = look.person;
  const aspect = framing.source.width / framing.source.height;
  const drift = (shot: Shot, k: number) => ({ ...shot, h: shot.h * (1 + 0.035 * k) });
  const target = drift(def.shot(now?.moment ?? null, person, aspect), now ? clamp(t / dur) : 0);
  const from = before && before.moment !== now?.moment ? drift(def.shot(before.moment, person, aspect), 1) : since > 0 && now ? def.shot(null, person, aspect) : target;
  const opened = raw ? ramp(time, raw + 0.12, 0.55, inOut) : 1; // once the recording has faded, its edge can't show
  const shot = mixShot(rawShot(person, aspect), mixShot(from, target, ramp(t, 0, 0.45, inOut)), opened);
  const box = shotBox(shot, person, aspect);
  const framed = shot.framed;
  const chest = clamp(target.top + person.headHeight * target.h + 58, 1040, 1230);

  const graded = raw ? ramp(time, raw, 0.3, smooth) : 1;
  const badAt = now?.moment.tone === "bad" ? cueTime(now.cues, 0, 1, dur) : Infinity;
  const bad = ramp(t, badAt, 0.25, smooth) * (now ? leaving(t, dur) : 0);

  // ponytail: laid out for 9:16. Other shapes get the same tall stage, centred, with the room filling the sides.
  const scale = Math.min(width / STAGE_W, height / STAGE_H);
  const side = (width / scale - STAGE_W) / 2;
  const above = (height / scale - STAGE_H) / 2;
  const stage: React.CSSProperties = {
    position: "absolute", left: side * scale, top: above * scale, width: STAGE_W, height: STAGE_H, transform: `scale(${scale})`, transformOrigin: "0 0",
  };
  const room = besideSource(src, look.room);
  const cutout = besideSource(src, look.cutout);
  const picture: React.CSSProperties = { position: "absolute", left: box.left, top: box.top, width: box.width, height: box.height, maxWidth: "none", maxHeight: "none" };
  // The framed speaker is cut at the card's sides and foot; the head may stick out of its top.
  const window = (top: number) =>
    framed > 0.001
      ? `inset(${mix(-above, top, framed)}px ${mix(-side, STAGE_W - card.x - card.w, framed)}px ${mix(-above, STAGE_H - card.y - card.h, framed)}px ${mix(-side, card.x, framed)}px round ${card.r * framed}px)`
      : undefined;
  const speakerWindow = window(card.top < card.y ? 0 : card.y);
  // The card's edge: in a room that follows the speaker it closes in with the picture.
  const edge = def.roomFollows
    ? {
        x: mix(-side, card.x, framed), y: mix(-above, card.y, framed), w: mix(STAGE_W + 2 * side, card.w, framed), h: mix(STAGE_H + 2 * above, card.h, framed),
      }
    : card;
  const edgeStyle: React.CSSProperties = { ...at(edge), borderRadius: def.roomFollows ? card.r * framed : card.r, opacity: framed };
  const tilted: React.CSSProperties = def.tilt && framed > 0.001
    ? { transform: `perspective(1800px) ${def.tilt((now ? t / dur : 0))}`, transformOrigin: `${card.x + card.w / 2}px ${card.y + card.h / 2}px` } : {};
  const volume = framing.sourceVolume ?? 1;

  const Behind = now && time > raw - 0.1 ? def.behind[now.moment.kind] : undefined;
  const Front = now && time > raw - 0.1 ? def.front[now.moment.kind] : undefined;
  const opening = now?.from === 0 ? raw : 0;
  const scene = now && {
    m: now.moment, cues: now.cues, t: t - opening, dur: dur - opening, aspect, chest,
  };
  const key = now ? `${now.moment.id}-${now.from}` : "";
  const roomProps = { room, time, bad, open: raw ? ramp(time, raw, 0.8, (x) => 1 - (1 - x) ** 2) : 1 };

  return (
    <AbsoluteFill style={{ backgroundColor: def.ground, overflow: "hidden", color: "#fff" }}>
      {def.roomFollows ? (
        <>
          {framed > 0.001 && Stage && <Stage time={time} bad={bad} />}
          <div style={stage}>
            <div style={{ position: "absolute", inset: 0, ...tilted }}>
              {framed > 0.001 && <div style={{ ...edgeStyle, boxShadow: def.frameStyle.shadow }} />}
              <div style={{ position: "absolute", inset: 0, clipPath: window(card.y) }}>
                <div style={{ position: "absolute", inset: `${-above}px ${-side}px`, overflow: "hidden" }}>
                  {/* A canvas wider than the stage shows more wall than the recording has: there it fills the frame instead. */}
                  <Room {...roomProps} box={side > 1 ? null : { ...box, top: box.top + above }} />
                </div>
              </div>
            </div>
          </div>
        </>
      ) : (
        <Room {...roomProps} box={null} />
      )}

      <div style={stage}>
        {framed > 0.001 && !def.roomFollows && (
          <div style={{ ...at(card), borderRadius: card.r, overflow: "hidden", opacity: framed, boxShadow: def.frameStyle.shadow }}>
            <AbsoluteFill style={{ backgroundImage: `url("${room}")`, backgroundSize: "cover", filter: def.frameStyle.roomFilter }} />
          </div>
        )}
        {Behind && scene && <Behind key={key} {...scene} />}
      </div>

      {/* The speaker, on their own transparent layer, in front of the words. Their
          grade and shadow are in the file: as CSS filters they were 60% of an export. */}
      <div style={stage}>
        <div style={{ position: "absolute", inset: 0, ...tilted }}>
          <div style={{ position: "absolute", inset: 0, clipPath: speakerWindow }}>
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
                  {c.outStart < (raw + 0.4) * fps && graded < 1 && (
                    <Video src={src} muted trimBefore={trimBefore} _experimentalInitiallyDrawCachedFrame style={{ ...picture, opacity: 1 - graded }} />
                  )}
                </Sequence>
              );
            })}
          </div>
          {framed > 0.001 && (
            <div style={{ ...edgeStyle, boxShadow: def.frameStyle.ring, clipPath: def.frameStyle.ringClip, pointerEvents: "none" }} />
          )}
          {framed > 0.001 && def.FrameOver && <div style={edgeStyle}><def.FrameOver /></div>}
        </div>
      </div>

      <AbsoluteFill style={{ opacity: graded * (Stage ? 1 - framed : 1), pointerEvents: "none" }}>
        <Overlay time={time} />
      </AbsoluteFill>
      {Front && scene && (
        <div style={{ ...stage, pointerEvents: "none" }}>
          <Front key={key} {...scene} />
        </div>
      )}
    </AbsoluteFill>
  );
};
