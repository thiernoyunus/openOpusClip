import React from "react";
import { AbsoluteFill, Freeze, useCurrentFrame, useVideoConfig } from "remotion";
import { Video, Audio } from "@remotion/media";
import type { FramingConfig, ShortVideoProps } from "../lib/types";
import { FontLoader, Subtitles } from "./Subtitles";
import { ReframedVideo } from "./ReframedVideo";
import { EditorialGrid } from "./EditorialGrid";
import { BrollLayer } from "./BrollLayer";
import { OverlaysLayer } from "./OverlaysLayer";
import { AudioLayer } from "./AudioLayer";
import { TextOverlays } from "./TextOverlays";
import { TransitionOverlay } from "./TransitionOverlay";
import { TransitionZoom } from "./TransitionZoom";
import { remapCaptions } from "../lib/edl";

type TextProps = Pick<ShortVideoProps, "framing" | "subtitles">;

const CaptionLayer: React.FC<TextProps> = ({ framing, subtitles }) => {
  const { fps } = useVideoConfig();

  // Caption words are stored in ms relative to captionsOriginFrame. Remap them
  // onto the output timeline (handles trims/cuts/reorder/duplication), dropping
  // words whose content was removed. Memoized so the O(clips×words) walk doesn't
  // re-run every playback frame.
  const remapped = React.useMemo(
    () => (subtitles && framing ? remapCaptions(subtitles.captions, framing, fps) : null),
    [subtitles, framing, fps]
  );
  if (!subtitles) return null;
  return <Subtitles config={remapped ? { ...subtitles, captions: remapped } : subtitles} />;
};

/** Layer 6: music and sound effects. */
const AddedSound: React.FC<{ framing: FramingConfig }> = ({ framing }) => (
  <>
    {/* Background music (legacy single-track field). normalizeFraming
        migrates this into `audio[]` on load, so in practice this is null
        once a framing has passed through the editor. */}
    {framing.music && (
      <Audio src={framing.music.url} volume={framing.music.volume} loop />
    )}

    {/* Generic audio track (SFX + music), supersedes `music` */}
    <AudioLayer framing={framing} />
  </>
);

/** Layers 4-5: everything drawn on top of the (darkened) picture, bottom first. */
const TEXT_LAYERS: Array<React.FC<TextProps>> = [
  // Layer 4: Animated subtitles
  CaptionLayer,
  // Layer 5: Free-positioned text overlays
  ({ framing }) => (framing ? <TextOverlays framing={framing} /> : null),
];

/**
 * What the fast export has the browser draw: the image overlays, which sit under
 * the fades (index 0, see UNDER_FADES in render-service/src/fast-slice.ts), and
 * the text on top.
 */
const SHEET_LAYERS: Array<React.FC<TextProps>> = [
  ({ framing }) => (framing ? <OverlaysLayer framing={framing} /> : null),
  ...TEXT_LAYERS,
];

/**
 * Main composition that layers all post-processing on top of the base video.
 * Uses @remotion/media Video for browser-side rendering compatibility.
 *
 * Base layer is either the pre-baked clip (videoUrl) or, when framing +
 * sourceVideoUrl are provided, a live non-destructive reframe of the original
 * 16:9 source (see ReframedVideo).
 */
export const ShortVideo: React.FC<Record<string, unknown>> = (rawProps) => {
  const { videoUrl, sourceVideoUrl, framing, subtitles } =
    rawProps as unknown as ShortVideoProps;
  return (
    <AbsoluteFill style={{ backgroundColor: "#000" }}>
      {/* Layers 1+2: footage (base video + b-roll). When framing exists they
          are wrapped in TransitionZoom so the zoom cut-style scales the
          FOOTAGE only — captions/text/overlays (layers 3+) are not scaled. */}
      {framing ? (
        <TransitionZoom framing={framing}>
          {/* Layer 1: Base video */}
          {sourceVideoUrl && framing.look && !framing.look.hidden ? (
            <EditorialGrid src={sourceVideoUrl} framing={framing} look={framing.look} />
          ) : sourceVideoUrl ? (
            <ReframedVideo src={sourceVideoUrl} framing={framing} />
          ) : (
            <Video
              src={videoUrl}
              style={{ width: "100%", height: "100%", objectFit: "cover" }}
            />
          )}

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
        <Video
          src={videoUrl}
          style={{ width: "100%", height: "100%", objectFit: "cover" }}
        />
      )}

      {/* Layer 3: Transitions (fade in/out, smooth cuts) — darkens picture */}
      {framing && <TransitionOverlay framing={framing} />}

      {/* The caption fonts, which the text overlays use too. */}
      <FontLoader />

      {TEXT_LAYERS.map((Layer, i) => (
        <Layer key={i} framing={framing} subtitles={subtitles} />
      ))}

      {framing && <AddedSound framing={framing} />}
    </AbsoluteFill>
  );
};

export interface OverlaySheetProps extends ShortVideoProps {
  sheet?: {
    /** Output frames whose text to draw; absent = every frame. */
    frames?: number[];
    perSheet: number;
    /** The strip of the canvas to show. */
    top: number;
    height: number;
    /** Index in SHEET_LAYERS; absent = all of them, each in its own element. */
    layer?: number;
  };
  /** Draw nothing, only play the added music and sounds. */
  soundOnly?: boolean;
  /** Which request these props belong to; see `drawnSheet` below. */
  sheetId?: number;
}

/**
 * Only the images and text, on a transparent background, for the fast export
 * (render-service/src/fast-export.ts). Each frame is a contact sheet: the text of
 * several output frames stacked in one picture, so one screenshot (or one look
 * at the page) covers many of them.
 */
export const OverlaySheet: React.FC<Record<string, unknown>> = (rawProps) => {
  const { framing, subtitles, sheet, soundOnly, sheetId, width, height } =
    rawProps as unknown as OverlaySheetProps;
  const frame = useCurrentFrame();
  const first = frame * (sheet?.perSheet ?? 0);
  const { durationInFrames } = useVideoConfig();
  // Remotion can report "ready" just before React has drawn the frame it was
  // asked for, so the fast export waits for this too.
  React.useLayoutEffect(() => {
    (window as unknown as { drawnSheet: string }).drawnSheet = `${sheetId}:${frame}`;
  });
  if (soundOnly) return framing ? <AddedSound framing={framing} /> : null;
  if (!sheet) return null;
  const frames =
    sheet.frames ?? Array.from({ length: durationInFrames }, (_, i) => i);
  return (
    <>
      <FontLoader />
      {frames.slice(first, first + sheet.perSheet).map((f, i) => (
        <div
          key={f}
          data-frame={f}
          style={{
            position: "absolute",
            left: 0,
            top: i * sheet.height,
            width,
            height: sheet.height,
            overflow: "hidden",
          }}
        >
          <div style={{ position: "absolute", left: 0, top: -sheet.top, width, height }}>
            <Freeze frame={f}>
              {SHEET_LAYERS.map((Layer, l) =>
                sheet.layer === undefined || sheet.layer === l ? (
                  <AbsoluteFill key={l} data-layer={l}>
                    <Layer framing={framing} subtitles={subtitles} />
                  </AbsoluteFill>
                ) : null
              )}
            </Freeze>
          </div>
        </div>
      ))}
    </>
  );
};
