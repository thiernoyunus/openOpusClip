import React from "react";
import { AbsoluteFill, useCurrentFrame, useVideoConfig } from "remotion";
import type { FramingConfig } from "../lib/types";
import { transitionDim } from "../lib/transitions";

/**
 * Black overlay driving all three transitions deterministically from the EDL:
 * fade in / fade out at the clip ends, and a short dip-to-black at each
 * internal cut boundary ("smooth cuts"). Rendered above the video, below
 * captions, so it darkens picture but not text.
 */
export const TransitionOverlay: React.FC<{ framing: FramingConfig }> = ({
  framing,
}) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const opacity = transitionDim(framing, frame, fps);
  if (opacity <= 0) return null;
  return (
    <AbsoluteFill
      style={{ backgroundColor: "#000", opacity, pointerEvents: "none" }}
    />
  );
};
