import React from "react";
import { AbsoluteFill, Freeze, useCurrentFrame, useVideoConfig } from "remotion";
import { Video, Audio } from "@remotion/media";
import type { ShortVideoProps } from "../lib/types";
import { Subtitles } from "./Subtitles";
import { HookOverlay } from "./HookOverlay";
import { VideoEffects } from "./VideoEffects";
import { ReframedVideo } from "./ReframedVideo";
import { BrollLayer } from "./BrollLayer";
import { OverlaysLayer } from "./OverlaysLayer";
import { AudioLayer } from "./AudioLayer";
import { TextOverlays } from "./TextOverlays";
import { TransitionOverlay } from "./TransitionOverlay";
import { TransitionZoom } from "./TransitionZoom";
import { remapCaptions } from "../lib/edl";

/**
 * Main composition that layers all post-processing on top of the base video.
 * Uses @remotion/media Video for browser-side rendering compatibility.
 *
 * Base layer is either the pre-baked clip (videoUrl) or, when framing +
 * sourceVideoUrl are provided, a live non-destructive reframe of the original
 * 16:9 source (see ReframedVideo).
 */
export const ShortVideo: React.FC<Record<string, unknown>> = (rawProps) => {
  const { videoUrl, sourceVideoUrl, framing, subtitles, hook, effects } =
    rawProps as unknown as ShortVideoProps;
  const { fps } = useVideoConfig();
  // Fast export (render-service/src/fast-export.ts): draw only what sits on top
  // of the footage, on a transparent background; ffmpeg draws the footage.
  const overlayOnly = rawProps.overlayOnly === true;

  // Caption words are stored in ms relative to captionsOriginFrame. Remap them
  // onto the output timeline (handles trims/cuts/reorder/duplication), dropping
  // words whose content was removed. Memoized so the O(clips×words) walk doesn't
  // re-run every playback frame.
  const remapped = React.useMemo(
    () => (subtitles && framing ? remapCaptions(subtitles.captions, framing, fps) : null),
    [subtitles, framing, fps]
  );
  const effectiveSubtitles =
    subtitles && remapped ? { ...subtitles, captions: remapped } : subtitles;

  return (
    <AbsoluteFill style={overlayOnly ? undefined : { backgroundColor: "#000" }}>
      {/* Layers 1+2: footage (base video + b-roll). When framing exists they
          are wrapped in TransitionZoom so the zoom cut-style scales the
          FOOTAGE only — captions/text/overlays (layers 3+) are not scaled. */}
      {overlayOnly ? null : framing ? (
        <TransitionZoom framing={framing}>
          {/* Layer 1: Base video with optional zoom/color effects */}
          <VideoEffects config={effects}>
            {sourceVideoUrl ? (
              <ReframedVideo src={sourceVideoUrl} framing={framing} />
            ) : (
              <Video
                src={videoUrl}
                style={{ width: "100%", height: "100%", objectFit: "cover" }}
              />
            )}
          </VideoEffects>

          {/* Layer 2: B-roll inserts (cover the base during a span). Renders
              legacy `broll[]` only — normalizeFraming migrates it into
              `overlays[]` on load, so in practice this is empty once a
              framing has passed through the editor. */}
          <BrollLayer framing={framing} />

          {/* Layer 2b: generic overlay track (video/image), supersedes b-roll */}
          <OverlaysLayer framing={framing} />
        </TransitionZoom>
      ) : (
        // No framing: plain base video, no zoom transition / b-roll.
        <VideoEffects config={effects}>
          <Video
            src={videoUrl}
            style={{ width: "100%", height: "100%", objectFit: "cover" }}
          />
        </VideoEffects>
      )}

      {/* Layer 3: Transitions (fade in/out, smooth cuts) — darkens picture */}
      {framing && <TransitionOverlay framing={framing} />}

      {/* Layer 4: Animated subtitles */}
      {effectiveSubtitles && <Subtitles config={effectiveSubtitles} />}

      {/* Layer 5: Free-positioned text overlays */}
      {framing && <TextOverlays framing={framing} />}

      {/* Layer 6: Hook text overlay */}
      {hook && <HookOverlay config={hook} />}

      {/* Layer 7: Background music (legacy single-track field). normalizeFraming
          migrates this into `audio[]` on load, so in practice this is null
          once a framing has passed through the editor. */}
      {!overlayOnly && framing?.music && (
        <Audio src={framing.music.url} volume={framing.music.volume} loop />
      )}

      {/* Layer 7b: generic audio track (SFX + music), supersedes `music` */}
      {!overlayOnly && framing && <AudioLayer framing={framing} />}
    </AbsoluteFill>
  );
};

/**
 * Contact sheet of overlay pictures for the fast export: each tile is the strip
 * of the canvas (band) at one output frame, so one screenshot captures many
 * frames. The footage itself is drawn by ffmpeg.
 */
export const OverlaySheet: React.FC<Record<string, unknown>> = (p) => {
  const sheet = p.sheet as { frames: number[]; perSheet: number; y: number; h: number; canvasH: number } | undefined;
  const at = useCurrentFrame();
  const { width } = useVideoConfig();
  if (!sheet) return null;
  const mine = sheet.frames.slice(at * sheet.perSheet, (at + 1) * sheet.perSheet);
  return (
    <AbsoluteFill>
      {mine.map((frame, i) => (
        <div key={i} style={{ position: "absolute", left: 0, top: i * sheet.h, width, height: sheet.h, overflow: "hidden" }}>
          <div style={{ position: "absolute", left: 0, top: -sheet.y, width, height: sheet.canvasH }}>
            <Freeze frame={frame}>
              <ShortVideo {...p} overlayOnly />
            </Freeze>
          </div>
        </div>
      ))}
    </AbsoluteFill>
  );
};
