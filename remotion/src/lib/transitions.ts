import type { FramingConfig } from "./types";
import { placedRanges, outputDurationFrames } from "./edl.ts";

const FADE = 15; // frames for fade in/out
const DIP = 5; // frames each side of a cut boundary for the smooth-cut dip

/** How black the picture is faded at an output frame (0 = not at all). */
export const transitionDim = (
  framing: FramingConfig,
  frame: number,
  fps: number
): number => {
  const t = framing.transitions;
  if (!t || (!t.fadeIn && !t.fadeOut && !t.cutCrossfade)) return 0;

  const total = outputDurationFrames(framing, fps);
  let opacity = 0;

  if (t.fadeIn && frame < FADE) {
    opacity = Math.max(opacity, 1 - frame / FADE);
  }
  if (t.fadeOut && frame > total - FADE) {
    opacity = Math.max(opacity, (frame - (total - FADE)) / FADE);
  }
  // Dip-to-black only when smooth cuts are on AND the style is dip (default).
  // The 'zoom' cut style is handled by TransitionZoom instead.
  if (t.cutCrossfade && t.cutStyle !== "zoom") {
    const ranges = placedRanges(framing, fps);
    for (let i = 1; i < ranges.length; i++) {
      const boundary = ranges[i].outStart;
      const dist = Math.abs(frame - boundary);
      if (dist < DIP) opacity = Math.max(opacity, 1 - dist / DIP);
    }
  }
  return opacity;
};
