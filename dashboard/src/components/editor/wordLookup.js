import { placedClips } from '../../../../remotion/src/lib/edl.ts';

// Same answers as the functions of the same name in edl.ts, for the panels that
// ask once per transcript word: those walk every clip for every word, these
// look the clip up. Exports keep using edl.ts itself.

// The layout is kept per clip list. Clip lists are never changed in place:
// every edit makes a new one.
const layouts = new WeakMap();

function layoutOf(framing, fps) {
    const { clips } = framing;
    // Old projects have no clip list to remember the layout by.
    const key = Array.isArray(clips) && clips.length > 0 ? clips : null;
    const hit = key && layouts.get(key);
    if (hit && hit.srcFps === framing.source.fps && hit.fps === fps) return hit;
    const placed = placedClips(framing, fps);
    const sorted = placed
        .filter((p) => p.sourceEnd > p.sourceStart)
        .sort((a, b) => a.sourceStart - b.sourceStart);
    // Clips that share footage have to be searched one by one.
    const shared = sorted.some((p, i) => i > 0 && p.sourceStart < sorted[i - 1].sourceEnd);
    const layout = { srcFps: framing.source.fps, fps, placed, bySource: shared ? null : sorted };
    if (key) layouts.set(key, layout);
    return layout;
}

/** The placed clips showing a source frame, in playback order. */
function clipsShowing(framing, src, fps) {
    const { placed, bySource } = layoutOf(framing, fps);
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
}

const toOutput = (p, src, framing, fps) =>
    p.outStart + Math.round(((src - p.sourceStart) / framing.source.fps) * fps);

export const sourceToOutputAll = (framing, srcFrame, fps) =>
    clipsShowing(framing, srcFrame, fps).map((p) => toOutput(p, srcFrame, framing, fps));

export const wordSourceToOutput = (framing, startSrc, endSrc, fps) => {
    const p = clipsShowing(framing, (startSrc + endSrc) / 2, fps)[0];
    if (!p) return null;
    const inClip = (src) => Math.max(p.sourceStart, Math.min(src, p.sourceEnd));
    return {
        outStart: toOutput(p, inClip(startSrc), framing, fps),
        outEnd: toOutput(p, inClip(endSrc), framing, fps),
    };
};
