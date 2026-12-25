import {
    interpolateCrop,
    smoothedFaceRect,
    cropForFace,
    centerCrop,
} from '@remotion-src/lib/reframe';
import { panelsForLayout } from '@remotion-src/compositions/ReframedVideo';

/**
 * Geometry shared by the Tracker and crop overlays: maps points between canvas
 * space (0..1 over the output composition) and source space (0..1 over the
 * original video), through whatever the active clip shows. The `clip` argument
 * is the active TimelineClip, resolved from the output playhead with
 * clipAtOutputFrame (edl.ts), so duplication/reorder stay unambiguous.
 */

const FULL = { x: 0, y: 0, w: 1, h: 1 };
const FULL_CANVAS = { left: 0, top: 0, width: 1, height: 1 };

const outAspect = (framing) => framing.outputWidth / framing.outputHeight;
/** Pixel aspect of a normalized canvas rect. */
const rectAspect = (framing, r) => (r.width / r.height) * outAspect(framing);

/** Crop following a panel's tracked face, or a center crop when there is none. */
function trackedCrop(framing, clip, panelIdx, aspect, srcFrame) {
    const { width: srcW, height: srcH } = framing.source;
    const trackId = clip.trackedFaceIds?.[panelIdx];
    const track = framing.faceTracks.find((t) => t.id === trackId);
    // Same window the renderer uses, or the zoom here would differ from the export.
    const face = smoothedFaceRect(track, srcFrame, { from: clip.sourceStart, to: clip.sourceEnd });
    return face ? cropForFace(face, aspect, srcW, srcH) : centerCrop(aspect, srcW, srcH);
}

/** The camera crop of a full-canvas clip without a manual crop. */
export function fillCrop(framing, clip, srcFrame) {
    return (
        interpolateCrop(clip.cameraKeyframes, srcFrame) ||
        centerCrop(outAspect(framing), framing.source.width, framing.source.height)
    );
}

/** The part of `crop` left showing once it is scaled to cover a rect of `aspect`. */
function coverCrop(framing, crop, aspect) {
    const cropAspect = (crop.w * framing.source.width) / (crop.h * framing.source.height);
    if (cropAspect > aspect) {
        const w = (crop.w * aspect) / cropAspect;
        return { ...crop, x: crop.x + (crop.w - w) / 2, w };
    }
    const h = (crop.h * cropAspect) / aspect;
    return { ...crop, y: crop.y + (crop.h - h) / 2, h };
}

/** Largest rect of the source's shape centered inside `rect`. */
function containRect(framing, rect) {
    const ratio = framing.source.width / framing.source.height / rectAspect(framing, rect);
    const width = rect.width * Math.min(1, ratio);
    const height = rect.height * Math.min(1, 1 / ratio);
    return {
        left: rect.left + (rect.width - width) / 2,
        top: rect.top + (rect.height - height) / 2,
        width,
        height,
    };
}

/**
 * What the canvas shows at a source frame: canvas rects, each with the source
 * crop drawn in it and the panel a click there assigns. Follows RangeContent
 * in ReframedVideo.tsx branch by branch; keep the two in step.
 */
export function visibleTiles(framing, clip, srcFrame) {
    const aspect = outAspect(framing);
    const fullCanvas = (crop) => [{ rect: FULL_CANVAS, crop: coverCrop(framing, crop, aspect), panelIdx: 0 }];

    if (clip.manualCrop) return fullCanvas(clip.manualCrop);
    if (Math.abs(aspect - 9 / 16) >= 0.01) {
        const srcAspect = framing.source.width / framing.source.height;
        return fullCanvas(aspect >= srcAspect - 1e-3 ? FULL : trackedCrop(framing, clip, 0, aspect, srcFrame));
    }
    if (clip.layout === 'fit') return [{ rect: containRect(framing, FULL_CANVAS), crop: FULL, panelIdx: 0 }];
    if (clip.layout === 'fill') return fullCanvas(fillCrop(framing, clip, srcFrame));

    const panels = panelsForLayout(clip.layout, 1, 1);
    const facePanel = panels.findIndex((p) => !p.content);
    return panels.map((panel, i) => {
        // Screen/gameplay panels follow nobody, so a person clicked there goes
        // to the speaker panel.
        const panelIdx = panel.content ? facePanel : i;
        const pinned = clip.panelCrops?.[i];
        if (panel.content && !pinned) return { rect: containRect(framing, panel), crop: FULL, panelIdx };
        const panelAspect = rectAspect(framing, panel);
        const crop = pinned || trackedCrop(framing, clip, i, panelAspect, srcFrame);
        return { rect: panel, crop: coverCrop(framing, crop, panelAspect), panelIdx };
    });
}

const within = (v) => v >= 0 && v <= 1;

/**
 * Canvas point (0..1) → { src: {x, y} in source space, panelIdx }.
 * Returns null when the point doesn't hit visible source content.
 */
export function canvasToSource(framing, clip, srcFrame, pt) {
    for (const { rect, crop, panelIdx } of visibleTiles(framing, clip, srcFrame)) {
        const lx = (pt.x - rect.left) / rect.width;
        const ly = (pt.y - rect.top) / rect.height;
        if (within(lx) && within(ly)) {
            return { panelIdx, src: { x: crop.x + lx * crop.w, y: crop.y + ly * crop.h } };
        }
    }
    return null;
}

/** Source point (0..1) → canvas point (0..1), or null if not visible. */
export function sourceToCanvas(framing, clip, srcFrame, src) {
    for (const { rect, crop } of visibleTiles(framing, clip, srcFrame)) {
        const lx = (src.x - crop.x) / crop.w;
        const ly = (src.y - crop.y) / crop.h;
        if (within(lx) && within(ly)) {
            return { x: rect.left + lx * rect.width, y: rect.top + ly * rect.height };
        }
    }
    return null;
}

/**
 * The crop the composition would auto-apply to a panel at a source frame
 * (tracked face crop, or center crop) — the starting rect for the per-tile
 * crop modal when the tile has no manual crop yet.
 */
export function autoPanelCrop(framing, clip, panelIdx, srcFrame) {
    const panel = panelsForLayout(clip.layout, 1, 1)[panelIdx];
    return trackedCrop(framing, clip, panelIdx, rectAspect(framing, panel), srcFrame);
}

/**
 * Face tracks visible near a source frame, with their current source-space
 * center. Used both to render markers and to resolve a tracker click.
 */
export function facesAtSourceFrame(framing, srcFrame) {
    return framing.faceTracks
        .map((t) => {
            const rect = smoothedFaceRect(t, srcFrame);
            if (!rect) return null;
            return {
                id: t.id,
                center: { x: rect.x + rect.w / 2, y: rect.y + rect.h / 2 },
            };
        })
        .filter(Boolean);
}

/** Nearest face track to a source-space point (within maxDist), or null. */
export function nearestFace(faces, srcPt, maxDist = 0.2) {
    let best = null;
    let bestDist = maxDist;
    for (const f of faces) {
        const d = Math.hypot(f.center.x - srcPt.x, f.center.y - srcPt.y);
        if (d < bestDist) {
            bestDist = d;
            best = f;
        }
    }
    return best;
}
