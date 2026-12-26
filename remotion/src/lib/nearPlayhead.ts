import { useCurrentFrame, useRemotionEnvironment } from "remotion";

/** How early clips are mounted, hidden, so their video is ready in time. */
export const PREMOUNT_FRAMES = 30;

/**
 * A <Sequence> away from the playhead draws nothing but still re-renders on
 * every frame, which adds up when an edit has hundreds of clips and caption
 * lines. This tells the preview which ones to leave out. Exports keep them all.
 */
export const useNearPlayhead = () => {
  const frame = useCurrentFrame();
  const { isRendering } = useRemotionEnvironment();
  return (from: number, durationInFrames: number): boolean =>
    isRendering ||
    (frame >= from - PREMOUNT_FRAMES && frame < from + durationInFrames);
};
