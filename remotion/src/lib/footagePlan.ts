import type { CropRect, ShortVideoProps } from "./types";
import { placedClips, outputDurationFrames } from "./edl.ts";
import {
  centerCrop,
  cropForFace,
  interpolateCrop,
  panelsForLayout,
  smoothedFaceRect,
} from "./reframe.ts";
import { transitionDim } from "./transitions.ts";

/**
 * Where every piece of footage lands on the canvas, frame by frame, as plain
 * numbers. The fast export (render-service/src/fast-export.ts) draws the
 * footage from this list instead of screenshotting a browser for every frame.
 *
 * Mirrors RangeContent in compositions/ReframedVideo.tsx - keep the two in
 * step. Anything it can't describe exactly gets `unsupported`, and the export
 * then takes the normal path.
 */
export interface PlanPanel {
  left: number;
  top: number;
  width: number;
  height: number;
  /** Size the whole source frame is drawn at, in canvas px. */
  videoW: number;
  videoH: number;
  /** Per output frame: the point of the enlarged video at the panel's corner. */
  x: number[];
  y: number[];
}

export interface PlanClip {
  frames: number; // output frames
  /** Source position of the first output frame, in OUTPUT frames. */
  trimBefore: number;
  /**
   * "fit": where the whole source frame lands, blurred and darkened, behind the
   * panels. Null = no background.
   */
  background: { left: number; top: number; width: number; height: number } | null;
  panels: PlanPanel[];
}

export interface FootagePlan {
  unsupported: string | null;
  clips: PlanClip[];
  /** Output frame -> how black the footage is faded (0-1). Only faded frames. */
  dim: Record<number, number>;
  volume: number;
}

/** Drift in px we accept as "the same" before giving the clip back. */
const TOLERANCE = 0.5;

const BACKGROUND_ZOOM = 1.3;

export const footagePlan = (props: ShortVideoProps): FootagePlan => {
  const { framing, fps, width, height } = props;
  const plan: FootagePlan = { unsupported: null, clips: [], dim: {}, volume: 1 };
  if (!framing) return { ...plan, unsupported: "no framing" };
  const { source, faceTracks } = framing;
  const no = (why: string): FootagePlan => ({ ...plan, unsupported: why });
  plan.volume =
    framing.sourceVolume ?? (framing.music ? framing.music.originalVolume : 1);
  const tracks = new Map((faceTracks ?? []).map((t) => [t.id, t]));

  const tall = Math.abs(width / height - 9 / 16) < 0.01;

  for (const range of placedClips(framing, fps)) {
    const clip = range.clip;
    const srcFrame = (f: number) =>
      Math.min(
        range.sourceStart + Math.round(f * (source.fps / fps)),
        range.sourceEnd - 1
      );
    const out: PlanClip = {
      frames: range.outDuration,
      trimBefore: Math.round((range.sourceStart / source.fps) * fps),
      background: null,
      panels: [],
    };
    plan.clips.push(out);

    /** The whole source frame, contained in (or, for fit, as wide as) a box. */
    const whole = (left: number, top: number, w: number, h: number) => {
      const scale = Math.min(w / source.width, h / source.height);
      const videoW = source.width * scale;
      const videoH = source.height * scale;
      out.panels.push({
        left: left + (w - videoW) / 2,
        top: top + (h - videoH) / 2,
        width: videoW,
        height: videoH,
        videoW,
        videoH,
        x: [0],
        y: [0],
      });
    };

    if (tall && !clip.manualCrop && clip.layout === "fit") {
      if (source.height / source.width > height / width) return no("tall source");
      whole(0, 0, width, height);
      // FitFrame's background is the same picture zoomed 1.3x around the middle.
      // It asks for objectFit "cover" through `style`, which @remotion/media
      // ignores, so what both the preview and the normal export draw is the
      // letterboxed frame. This copies what they draw, not what they ask for.
      const { left, top, width: w, height: h } = out.panels[0];
      out.background = {
        left: width / 2 + (left - width / 2) * BACKGROUND_ZOOM,
        top: height / 2 + (top - height / 2) * BACKGROUND_ZOOM,
        width: w * BACKGROUND_ZOOM,
        height: h * BACKGROUND_ZOOM,
      };
      continue;
    }

    // Only a 9:16 canvas uses the layouts; any other shows one crop of the source.
    const single = !tall || clip.manualCrop || clip.layout === "fill";
    const panels = panelsForLayout(single ? "fill" : clip.layout, width, height);
    if (!single && panels.length === 1) return no(`layout ${clip.layout}`);
    for (const [i, panel] of panels.entries()) {
      const pinned = single ? clip.manualCrop : clip.panelCrops?.[i];
      if (panel.content && !pinned) {
        whole(panel.left, panel.top, panel.width, panel.height);
        continue;
      }
      const aspect = panel.width / panel.height;
      const track = tracks.get(clip.trackedFaceIds?.[i]);
      const cropAt = (frame: number): CropRect => {
        if (pinned) return pinned;
        const center = () => centerCrop(aspect, source.width, source.height);
        if (single && tall) return interpolateCrop(clip.cameraKeyframes, frame) ?? center();
        // As wide as the source, or wider: nothing to follow.
        if (single && aspect >= source.width / source.height - 1e-3) return { x: 0, y: 0, w: 1, h: 1 };
        const face = smoothedFaceRect(track, frame, {
          from: range.sourceStart,
          to: range.sourceEnd,
        });
        return face ? cropForFace(face, aspect, source.width, source.height) : center();
      };
      const p: PlanPanel = {
        left: panel.left,
        top: panel.top,
        width: panel.width,
        height: panel.height,
        videoW: 0,
        videoH: 0,
        x: [],
        y: [],
      };
      for (let f = 0; f < range.outDuration; f++) {
        const crop = cropAt(srcFrame(f));
        const scale = Math.max(
          panel.width / (crop.w * source.width),
          panel.height / (crop.h * source.height)
        );
        const videoW = source.width * scale;
        const videoH = source.height * scale;
        if (f === 0) {
          p.videoW = videoW;
          p.videoH = videoH;
        } else if (Math.abs(videoW - p.videoW) > TOLERANCE || Math.abs(videoH - p.videoH) > TOLERANCE) {
          return no("zoom changes inside a clip");
        }
        const x = crop.x * videoW - (panel.width - crop.w * videoW) / 2;
        const y = crop.y * videoH - (panel.height - crop.h * videoH) / 2;
        const maxX = videoW - panel.width;
        const maxY = videoH - panel.height;
        // Past the edge of the video the browser shows black.
        if (x < -TOLERANCE || y < -TOLERANCE || x > maxX + TOLERANCE || y > maxY + TOLERANCE) {
          return no("crop reaches past the video edge");
        }
        p.x.push(Math.max(0, Math.min(x, maxX)));
        p.y.push(Math.max(0, Math.min(y, maxY)));
      }
      out.panels.push(p);
    }
  }

  const total = outputDurationFrames(framing, fps);
  for (let f = 0; f < total; f++) {
    const dim = transitionDim(framing, f, fps);
    if (dim > 0) plan.dim[f] = Math.min(1, dim);
  }
  return plan;
};
