// Relative path instead of the @remotion-src alias, so plain node can check this file.
import { outputToSource, placedClips, sourceRangeToOutputRuns } from '../../../../remotion/src/lib/edl.ts';

const MIN_ITEM_LEN = 2; // source frames — min length for a text/overlay block
export const MIN_AUDIO_LEN = 2; // OUTPUT frames — min length for an audio block

/**
 * Apply an in-progress drag to one source-anchored track item (text overlay /
 * overlay), returning its patched { startFrame, endFrame } in SOURCE frames. The
 * dragged output delta is converted back to source via outputToSource at the
 * item's first output window, so the block follows the cursor on the OUTPUT axis
 * while staying anchored to content. Mirrors the clamp math used at commit.
 */
function itemDragPatch(framing, item, drag, fps) {
    const wins = sourceRangeToOutputRuns(framing, item.startFrame, item.endFrame, fps);
    if (wins.length === 0) return { startFrame: item.startFrame, endFrame: item.endFrame };
    const w = wins[0];
    const d = drag.deltaOut || 0;
    const dur = framing.source.durationFrames;
    if (drag.kind === 'item-trim') {
        if (d === 0) return { startFrame: item.startFrame, endFrame: item.endFrame };
        if (drag.edge === 'in') {
            let ns = outputToSource(framing, Math.max(0, w.outStart + d), fps);
            ns = Math.max(0, Math.min(ns, item.endFrame - MIN_ITEM_LEN));
            return { startFrame: ns, endFrame: item.endFrame };
        }
        const outEnd = w.outEnd + d;
        // Follow the edge into the next clips only while they continue further
        // down the source: one from earlier in it can't hold the item's end.
        const placed = placedClips(framing, fps);
        const clipOutEnd = (p) => p.outStart + p.outDuration;
        let i = placed.findIndex((p) => w.outStart < clipOutEnd(p));
        while (outEnd > clipOutEnd(placed[i]) && placed[i + 1]?.sourceStart >= placed[i].sourceEnd) i += 1;
        const p = placed[i];
        const ne = Math.min(p.sourceEnd, p.sourceStart + Math.round(((outEnd - p.outStart) / fps) * framing.source.fps));
        return { startFrame: item.startFrame, endFrame: Math.min(dur, Math.max(ne, item.startFrame + MIN_ITEM_LEN)) };
    }
    // item-move: shift both edges by the same source delta, preserving length.
    const len = item.endFrame - item.startFrame;
    const nsStart = outputToSource(framing, Math.max(0, w.outStart + d), fps);
    let start = item.startFrame + (nsStart - w.srcStart);
    start = Math.max(0, Math.min(start, dur - len));
    return { startFrame: start, endFrame: start + len };
}

/**
 * Apply an in-progress drag to one OUTPUT-anchored item (audio block, or an
 * overlay with anchor:'output'), returning its patched { startFrame, endFrame }
 * in OUTPUT frames. Left-trim outward is additionally clamped by how much
 * trimmed-off content actually exists (trimBefore): you can only reveal audio
 * that was previously trimmed away, not invent earlier content.
 */
function audioDragPatch(item, drag, totalOut) {
    const d = drag.deltaOut || 0;
    if (drag.kind === 'item-trim') {
        if (drag.edge === 'in') {
            const contentStart = drag.lane === 'audio' ? item.startFrame - (item.trimBefore || 0) : 0;
            const ns = Math.max(0, contentStart, Math.min(item.startFrame + d, item.endFrame - MIN_AUDIO_LEN));
            return { startFrame: ns, endFrame: item.endFrame };
        }
        const ne = Math.min(totalOut, Math.max(item.endFrame + d, item.startFrame + MIN_AUDIO_LEN));
        return { startFrame: item.startFrame, endFrame: ne };
    }
    const len = item.endFrame - item.startFrame;
    const start = Math.max(0, Math.min(item.startFrame + d, totalOut - len));
    return { startFrame: start, endFrame: start + len };
}

/** The dragged item's new { startFrame, endFrame }, on whichever axis it is anchored to. */
export function dragPatch(framing, item, drag, fps, totalOut) {
    return drag.lane === 'audio' || item.anchor === 'output'
        ? audioDragPatch(item, drag, totalOut)
        : itemDragPatch(framing, item, drag, fps);
}
