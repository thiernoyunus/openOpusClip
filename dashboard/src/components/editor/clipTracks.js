// Sorted sample frames per track, so counting the ones inside a clip is a quick
// lookup. Samples are never changed in place.
const sampleFrames = new WeakMap();
function framesOf(track) {
    let frames = sampleFrames.get(track.samples);
    if (!frames) {
        frames = Float64Array.from(track.samples, (s) => s.frame).sort();
        sampleFrames.set(track.samples, frames);
    }
    return frames;
}

/** How many of the sorted `frames` come before `frame`. */
function countBefore(frames, frame) {
    let lo = 0;
    let hi = frames.length;
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (frames[mid] < frame) lo = mid + 1;
        else hi = mid;
    }
    return lo;
}

/**
 * Face tracks visible inside a clip, sorted by coverage (how much of the clip's
 * source range they span). Used to decide which multi-person layouts are
 * possible and to offer panel assignments. Samples are recorded every ~2 frames.
 */
export function tracksInClip(framing, clip) {
    if (!framing || !clip) return [];
    const len = Math.max(1, clip.sourceEnd - clip.sourceStart);
    return framing.faceTracks
        .map((t) => {
            const frames = framesOf(t);
            const inClip = countBefore(frames, clip.sourceEnd) - countBefore(frames, clip.sourceStart);
            return { id: t.id, coverage: inClip / (len / 2) };
        })
        .filter((t) => t.coverage > 0.1)
        .sort((a, b) => b.coverage - a.coverage);
}
