import type { CaptionWord } from "./types";
import type { FramingConfig, TimelineClip } from "./types";

/**
 * EDL (edit decision list) math — the single source of truth for how the
 * framing's main video track maps onto the output timeline.
 *
 * v3: the main track is an ORDERED list of clips (framing.clips). Array index
 * is the playback order; a clip is a slice of source [sourceStart, sourceEnd).
 * The output timeline is the clips played back-to-back in array order, so a
 * source frame may appear in ZERO, ONE, or MANY output positions
 * (deletion / reorder / duplication). Rounding happens PER CLIP via
 * toOutputFrames(), and every consumer (Player, render-service, captions,
 * overlays, the editor timeline) derives from placedClips() so durations and
 * positions agree everywhere.
 *
 * Back-compat: v1/v2 configs (contiguous source-ordered segments + cuts) are
 * converted to clips on the fly by framingToClips(), so this module works
 * uniformly whether it receives a migrated v3 config or a raw legacy one.
 */

export interface SourceRange {
  startFrame: number;
  endFrame: number; // exclusive
}

// --- Legacy v1/v2 helpers (only used to derive clips from old configs) ---

/** Effective clip bounds for a v1/v2 config. */
export const clipBounds = (framing: FramingConfig): SourceRange => ({
  startFrame: framing.clipInFrame ?? 0,
  endFrame: framing.clipOutFrame ?? framing.source.durationFrames,
});

const sortedCuts = (framing: FramingConfig): SourceRange[] =>
  [...(framing.cuts ?? [])].sort((a, b) => a.startFrame - b.startFrame);

/** v1/v2 playable source ranges: [clipIn, clipOut] minus cuts, in source order. */
export const keptRanges = (framing: FramingConfig): SourceRange[] => {
  const { startFrame: clipIn, endFrame: clipOut } = clipBounds(framing);
  const ranges: SourceRange[] = [];
  let cursor = clipIn;
  for (const cut of sortedCuts(framing)) {
    const cutStart = Math.max(cut.startFrame, clipIn);
    const cutEnd = Math.min(cut.endFrame, clipOut);
    if (cutEnd <= cursor) continue;
    if (cutStart > cursor) ranges.push({ startFrame: cursor, endFrame: cutStart });
    cursor = Math.max(cursor, cutEnd);
  }
  if (cursor < clipOut) ranges.push({ startFrame: cursor, endFrame: clipOut });
  return ranges;
};

/**
 * The main track as an ordered clip list. Returns framing.clips when present
 * (v3); otherwise derives clips from v1/v2 segments + cuts so the kept content
 * and order are preserved exactly (this is also the migration algorithm reused
 * by the editor's normalizeFraming).
 */
export const framingToClips = (framing: FramingConfig): TimelineClip[] => {
  if (Array.isArray(framing.clips) && framing.clips.length > 0) return framing.clips;

  const segments = framing.segments ?? [];
  const clips: TimelineClip[] = [];
  for (const r of keptRanges(framing)) {
    for (const s of segments) {
      const a = Math.max(r.startFrame, s.startFrame);
      const b = Math.min(r.endFrame, s.endFrame);
      if (b <= a) continue;
      clips.push({
        id: `${s.id}__${a}`,
        sourceStart: a,
        sourceEnd: b,
        layout: s.layout,
        trackedFaceIds: [...s.trackedFaceIds],
        cameraKeyframes: s.cameraKeyframes,
        manualCrop: s.manualCrop,
        panelCrops: s.panelCrops,
        captionPlacement: s.captionPlacement,
      });
    }
  }
  if (clips.length === 0) {
    // v1 / degenerate: one full-span clip so the editor never shows an empty track.
    const { startFrame, endFrame } = clipBounds(framing);
    const s = segments[0];
    clips.push({
      id: "clip-0",
      sourceStart: startFrame,
      sourceEnd: Math.max(endFrame, startFrame + 1),
      layout: s?.layout ?? "fit",
      trackedFaceIds: s ? [...s.trackedFaceIds] : [],
      cameraKeyframes: s?.cameraKeyframes ?? [],
      manualCrop: s?.manualCrop ?? null,
      panelCrops: s?.panelCrops ?? null,
      captionPlacement: s?.captionPlacement,
    });
  }
  return clips;
};

// --- Output-axis math (everything derives from placedClips) ---

/** Source-frame count -> output-frame count at the composition fps. */
export const toOutputFrames = (
  srcFrames: number,
  srcFps: number,
  fps: number
): number => Math.max(1, Math.round((srcFrames / srcFps) * fps));

export interface PlacedClip {
  clipIndex: number; // index in the clip array == playback order
  clip: TimelineClip; // carries the framing props (layout, faces, keyframes, crop)
  sourceStart: number;
  sourceEnd: number; // exclusive
  outStart: number; // output frames
  outDuration: number; // output frames
}

// The editor asks for the layout once per transcript word, so remember it per
// clip list. Clip lists are never changed in place: every edit makes a new one.
const placedCache = new WeakMap<
  TimelineClip[],
  { srcFps: number; fps: number; placed: PlacedClip[]; bySource: PlacedClip[] | null }
>();

/**
 * Clips placed back-to-back on the output timeline, in array order. The result
 * is shared between callers: copy it before changing it.
 */
export const placedClips = (
  framing: FramingConfig,
  fps: number
): PlacedClip[] => {
  const clips = framing.clips;
  // v1/v2 configs have no clip list to remember the layout by.
  if (!Array.isArray(clips) || clips.length === 0) return placeClips(framing, fps);
  const srcFps = framing.source.fps;
  const hit = placedCache.get(clips);
  if (hit && hit.srcFps === srcFps && hit.fps === fps) return hit.placed;
  const placed = placeClips(framing, fps);
  placedCache.set(clips, { srcFps, fps, placed, bySource: sortedBySource(placed) });
  return placed;
};

/** Clips in source order, or null when any of them share footage. */
const sortedBySource = (placed: PlacedClip[]): PlacedClip[] | null => {
  const sorted = placed
    .filter((p) => p.sourceEnd > p.sourceStart)
    .sort((a, b) => a.sourceStart - b.sourceStart);
  return sorted.every((p, i) => i === 0 || p.sourceStart >= sorted[i - 1].sourceEnd)
    ? sorted
    : null;
};

/** The placed clips showing a source frame, in playback order. */
const clipsShowing = (
  framing: FramingConfig,
  src: number,
  fps: number
): PlacedClip[] => {
  const placed = placedClips(framing, fps);
  const bySource = framing.clips && placedCache.get(framing.clips)?.bySource;
  if (!bySource) return placed.filter((p) => src >= p.sourceStart && src < p.sourceEnd);
  // No shared footage, so at most one clip: the last one starting by `src`.
  let lo = 0;
  let hi = bySource.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (bySource[mid].sourceStart <= src) lo = mid + 1;
    else hi = mid;
  }
  const p = bySource[lo - 1];
  return p && src < p.sourceEnd ? [p] : [];
};

const placeClips = (framing: FramingConfig, fps: number): PlacedClip[] => {
  const out: PlacedClip[] = [];
  let cursor = 0;
  framingToClips(framing).forEach((clip, i) => {
    const dur = toOutputFrames(
      clip.sourceEnd - clip.sourceStart,
      framing.source.fps,
      fps
    );
    out.push({
      clipIndex: i,
      clip,
      sourceStart: clip.sourceStart,
      sourceEnd: clip.sourceEnd,
      outStart: cursor,
      outDuration: dur,
    });
    cursor += dur;
  });
  return out;
};

/**
 * Kept ranges annotated with their output-timeline position — the shape the
 * composition (Sequence from/duration) and transitions consume. Thin alias over
 * placedClips so those consumers need (almost) no change; `.clip` is added so
 * the framing props travel with each placed range.
 */
export interface PlacedRange extends SourceRange {
  outStart: number; // output frames
  outDuration: number; // output frames
  clip: TimelineClip;
}

export const placedRanges = (
  framing: FramingConfig,
  fps: number
): PlacedRange[] =>
  placedClips(framing, fps).map((p) => ({
    startFrame: p.sourceStart,
    endFrame: p.sourceEnd,
    outStart: p.outStart,
    outDuration: p.outDuration,
    clip: p.clip,
  }));

/** Total output duration in composition frames. */
export const outputDurationFrames = (
  framing: FramingConfig,
  fps: number
): number => placedClips(framing, fps).reduce((acc, p) => acc + p.outDuration, 0);

/** Output frame -> source frame (clamped into the last clip). For seek/scrub. */
export const outputToSource = (
  framing: FramingConfig,
  outFrame: number,
  fps: number
): number => {
  const placed = placedClips(framing, fps);
  if (placed.length === 0) return 0;
  for (const p of placed) {
    if (outFrame < p.outStart + p.outDuration) {
      const offset = Math.max(0, outFrame - p.outStart);
      return Math.min(
        p.sourceStart + Math.round((offset / fps) * framing.source.fps),
        p.sourceEnd - 1
      );
    }
  }
  const last = placed[placed.length - 1];
  return last.sourceEnd - 1;
};

/**
 * Every output frame a source frame is visible at — 0 (deleted), 1, or many
 * (duplicated). Used to decide whether a transcript word is cut, and for
 * placing source-anchored content.
 */
export const sourceToOutputAll = (
  framing: FramingConfig,
  srcFrame: number,
  fps: number
): number[] =>
  clipsShowing(framing, srcFrame, fps).map(
    (p) =>
      p.outStart +
      Math.round(((srcFrame - p.sourceStart) / framing.source.fps) * fps)
  );

/**
 * Map a caption word (its source start/end frames) onto a single output window,
 * via the clip occurrence that owns the word's MIDPOINT — the same rule
 * remapCaptions uses. Returns null when the word was removed. This is
 * occurrence-aware (unlike a per-frame source->output lookup), so a word whose
 * end sits exactly on a clip boundary, or a timeline that has been reordered,
 * still maps start AND end into the same clip. For transcript seek/highlight.
 */
export const wordSourceToOutput = (
  framing: FramingConfig,
  startSrc: number,
  endSrc: number,
  fps: number
): { outStart: number; outEnd: number } | null => {
  const srcFps = framing.source.fps;
  const mid = (startSrc + endSrc) / 2;
  const p = clipsShowing(framing, mid, fps)[0];
  if (!p) return null;
  const toOut = (s: number) =>
    p.outStart +
    Math.round(
      ((Math.max(p.sourceStart, Math.min(s, p.sourceEnd)) - p.sourceStart) /
        srcFps) *
        fps
    );
  return { outStart: toOut(startSrc), outEnd: toOut(endSrc) };
};

export interface OutputWindow {
  outStart: number;
  outEnd: number; // exclusive
  srcStart: number; // source frame where this window's overlap begins
  srcEnd: number; // source frame where it ends (exclusive)
}

/**
 * The output windows where a source range [sStart, sEnd) is visible — one per
 * intersecting clip (so a range spanning reordered/duplicated/split clips yields
 * several windows). Each window carries the source overlap [srcStart, srcEnd) so
 * callers can preserve playback offset (e.g. b-roll continuing across a split
 * rather than restarting). Used to place source-anchored text overlays and b-roll.
 */
export const sourceRangeToOutputWindows = (
  framing: FramingConfig,
  sStart: number,
  sEnd: number,
  fps: number
): OutputWindow[] => {
  const srcFps = framing.source.fps;
  const wins: OutputWindow[] = [];
  for (const p of placedClips(framing, fps)) {
    const a = Math.max(sStart, p.sourceStart);
    const b = Math.min(sEnd, p.sourceEnd);
    if (b <= a) continue;
    const off = (s: number) =>
      p.outStart + Math.round(((s - p.sourceStart) / srcFps) * fps);
    const outStart = off(a);
    wins.push({ outStart, outEnd: Math.max(off(b), outStart + 1), srcStart: a, srcEnd: b });
  }
  return wins;
};

/**
 * The same windows, but runs that touch on the OUTPUT axis merged into one. A
 * b-roll laid across a layout switch spans two clips and so yields two windows;
 * on the timeline that draws as a block plus an untouchable "echo" you can't
 * grab or trim. Merged, a visually continuous run is one block. Playback keeps
 * using the unmerged windows (each clip needs its own Sequence).
 */
export const sourceRangeToOutputRuns = (
  framing: FramingConfig,
  sStart: number,
  sEnd: number,
  fps: number
): OutputWindow[] => {
  const runs: OutputWindow[] = [];
  for (const w of sourceRangeToOutputWindows(framing, sStart, sEnd, fps)) {
    const prev = runs[runs.length - 1];
    // 1-frame tolerance: each window rounds its own edges independently.
    if (prev && w.outStart - prev.outEnd <= 1) {
      prev.outEnd = w.outEnd;
      prev.srcEnd = w.srcEnd;
    } else {
      runs.push({ ...w });
    }
  }
  return runs;
};

/** The clip under the output playhead. For the tracker overlay / active-clip UI. */
export const clipAtOutputFrame = (
  framing: FramingConfig,
  outFrame: number,
  fps: number
): PlacedClip | null => {
  const placed = placedClips(framing, fps);
  for (const p of placed) if (outFrame < p.outStart + p.outDuration) return p;
  return placed[placed.length - 1] ?? null;
};

/**
 * Remap caption words (ms relative to captionsOriginFrame, the original clip
 * start) onto the output timeline. Dual walk: for each placed clip, emit the
 * words whose source MIDPOINT falls inside that clip's range, shifted into that
 * clip's output window. Naturally handles deletion (word in no clip → dropped),
 * duplication (emitted once per occurrence) and reorder (output order).
 */
export const remapCaptions = (
  captions: CaptionWord[] | undefined,
  framing: FramingConfig,
  fps: number
): CaptionWord[] => {
  if (!captions) return [];
  const srcFps = framing.source.fps;
  // Caption ms are relative to the ORIGINAL clip start (captionsOriginFrame),
  // captured once at generation time, so head trims don't shift subtitles.
  const origin = framing.captionsOriginFrame ?? clipBounds(framing).startFrame;
  // Words flagged captionHidden ("Remove caption only") stay in the video/audio
  // but are dropped from the burned-in captions here, the same single choke
  // point where cut words disappear.
  const wordSrc = captions.filter((w) => !w.captionHidden).map((w) => {
    const startSrc = origin + Math.round((w.startMs / 1000) * srcFps);
    const endSrc = origin + Math.round((w.endMs / 1000) * srcFps);
    return { w, startSrc, endSrc, midSrc: (startSrc + endSrc) / 2 };
  });
  const placed = placedClips(framing, fps);
  const wordsByClip: (typeof wordSrc)[] = placed.map(() => []);
  for (const ws of wordSrc) {
    for (const p of clipsShowing(framing, ws.midSrc, fps)) wordsByClip[p.clipIndex].push(ws);
  }
  const out: CaptionWord[] = [];
  placed.forEach((p, occurrence) => {
    const toOut = (s: number) =>
      p.outStart +
      Math.round(
        ((Math.max(p.sourceStart, Math.min(s, p.sourceEnd)) - p.sourceStart) /
          srcFps) *
          fps
      );
    for (const ws of wordsByClip[occurrence]) {
      const startOut = toOut(ws.startSrc);
      const endOut = toOut(ws.endSrc);
      out.push({
        // Spread keeps per-word metadata (emoji, highlight, …); only timing is rewritten.
        ...ws.w,
        startMs: (startOut / fps) * 1000,
        endMs: Math.max((endOut / fps) * 1000, (startOut / fps) * 1000 + 60),
        // Carry the owning clip's caption placement (transient) so the renderer
        // positions this word's block per-clip; undefined → global position.
        placement: p.clip.captionPlacement,
        occurrence,
      });
    }
  });
  return out;
};
