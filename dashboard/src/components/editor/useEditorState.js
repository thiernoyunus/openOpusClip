import { useReducer } from 'react';
import { cropForFace, panelsForLayout, smoothedFaceRect } from '@remotion-src/lib/reframe';
import { framingToClips, outputDurationFrames } from '@remotion-src/lib/edl';
import { readJson, writeJson } from '../../lib/storage';
import { MIN_CLIP_LEN, cutRangeFromClips, restoreRangeToClips } from './clipRestore';
import { tracksInClip } from './clipTracks';
import { facesForPanels } from './panelFaces';
import { applyEnhancements } from './phraseEdit';

const HISTORY_LIMIT = 50;
const COALESCE_MS = 500;
// Mirrors EditorCanvas.EDITOR_FPS (not imported here to avoid a circular
// import: EditorCanvas -> TrackerOverlay -> useEditorState). Only used for the
// one-time legacy music -> audio[] migration below, where an output-frame
// duration is needed before a Player/fps is available.
const EDITOR_FPS = 30;

// Unique clip ids. A module counter disambiguates clips created in the same
// tick (e.g. a multi-range cut that splits several clips at once).
let _clipSeq = 0;
const newClipId = () => `clip-${Date.now().toString(36)}-${(_clipSeq++).toString(36)}`;

// Real on-screen panel count for a layout (screenshare/gameplay have 2 tiles).
// Sizes panelCrops arrays so serialization never carries holes.
const panelCount = (layout) => panelsForLayout(layout, 1, 1).length;

/**
 * Editor state: the framing config being edited (schema: remotion/src/lib/types.ts),
 * the selected segment ids, a dirty flag for unsaved changes, and an
 * undo/redo history of framing snapshots (framing is immutable, so snapshots
 * are cheap references).
 */
export const editorReducer = (state, action) => {
    // Mutating actions snapshot the current framing for undo. A run of actions
    // with the same `coalesce` key (a slider drag, typing) shares the snapshot
    // taken before the first one, so it undoes in one step. Comparing `past`
    // ends the run as soon as anything else touches the history.
    const withHistory = (framing) => {
        const now = Date.now();
        const last = state.lastCoalesced;
        const joins = !!action.coalesce && last?.key === action.coalesce &&
            last.past === state.past && now - last.at < COALESCE_MS;
        const past = joins ? state.past : [...state.past.slice(-HISTORY_LIMIT + 1), state.framing];
        return {
            ...state,
            framing,
            dirty: true,
            past,
            future: [],
            lastCoalesced: { key: action.coalesce, at: now, past },
        };
    };

    // A caption drag is one undo step: its live moves (`transient`) skip history,
    // and the release passes the pre-drag framing (`original`) as the snapshot,
    // because the live moves already changed the current one.
    const commitDrag = (framing) => {
        if (action.transient) return { ...state, framing, dirty: true };
        const next = withHistory(framing);
        if (action.original === undefined) return next;
        return { ...next, past: [...state.past.slice(-HISTORY_LIMIT + 1), action.original] };
    };

    switch (action.type) {
        case 'LOAD':
            return {
                framing: normalizeFraming(action.framing),
                selectedIds: [],
                dirty: false,
                past: [],
                future: [],
            };
        case 'SELECT': {
            const { id, multi } = action;
            if (!multi) return { ...state, selectedIds: [id] };
            const has = state.selectedIds.includes(id);
            return {
                ...state,
                selectedIds: has
                    ? state.selectedIds.filter((s) => s !== id)
                    : [...state.selectedIds, id],
            };
        }
        case 'SET_LAYOUT': {
            // Applies to every selected clip, or every clip when requested by
            // the global layout menu. Switching layout clears any manual crop
            // because it belongs to the previous framing decision.
            const targetIds = new Set(action.clipIds || state.selectedIds);
            const panels = panelsForLayout(action.layout, 1, 1);
            const clips = state.framing.clips.map((c) => {
                if (!action.global && !targetIds.has(c.id)) return c;
                const trackedFaceIds = c.layout === action.layout
                    ? c.trackedFaceIds
                    : facesForPanels(panels, c.trackedFaceIds ?? [], tracksInClip(state.framing, c).map((t) => t.id));
                return { ...c, layout: action.layout, trackedFaceIds, manualCrop: null, panelCrops: null };
            });
            return withHistory({ ...state.framing, clips });
        }
        case 'SET_ASPECT': {
            // Clip-level output ratio (preview + export). Non-9:16 ignores the
            // per-segment fill/split/fit machinery at render time so the 9:16
            // layout choices stay intact and restore when switching back.
            const { outputWidth, outputHeight } = action;
            if (!outputWidth || !outputHeight) return state;
            return withHistory({
                ...state.framing,
                outputWidth,
                outputHeight,
            });
        }
        case 'SET_MANUAL_CROP': {
            const clips = state.framing.clips.map((c) =>
                c.id === action.clipId ? { ...c, manualCrop: action.crop } : c
            );
            return withHistory({ ...state.framing, clips });
        }
        case 'SET_PANEL_CROP': {
            // Per-tile manual crop on a multi-panel clip. crop=null clears that
            // tile (back to auto framing). Stored as a dense array sized to the
            // layout's panel count so it serializes without holes.
            const { clipId, panelIndex, crop } = action;
            const clips = state.framing.clips.map((c) => {
                if (c.id !== clipId) return c;
                const count = panelCount(c.layout);
                const next = Array.from({ length: count }, (_, i) =>
                    i === panelIndex ? (crop || null) : (c.panelCrops?.[i] ?? null)
                );
                return { ...c, panelCrops: next.every((p) => p == null) ? null : next };
            });
            return withHistory({ ...state.framing, clips });
        }
        case 'SET_SUBTITLES': {
            // Caption config lives on the framing object (optional key) so it
            // rides the existing save/export paths. null disables captions.
            return withHistory({ ...state.framing, subtitles: action.subtitles, captionsInitialized: true });
        }
        case 'SET_CLIP_CAPTION_PLACEMENT': {
            // Per-clip caption position override. placement:null clears it (back to
            // the global subtitle position).
            const { clipId, placement } = action;
            const clips = state.framing.clips.map((c) =>
                c.id === clipId ? { ...c, captionPlacement: placement || undefined } : c
            );
            const nextFraming = { ...state.framing, clips };
            return commitDrag(nextFraming);
        }
        case 'APPLY_CAPTION_PLACEMENT_TO_ALL': {
            // Promote one placement to the GLOBAL subtitle position and clear every
            // per-clip override, so the whole video uses one consistent position.
            const subs = state.framing.subtitles;
            if (!subs) return state;
            const p = action.placement || {};
            const nextSubs = { ...subs };
            if (typeof p.x === 'number' && typeof p.y === 'number') {
                nextSubs.x = p.x;
                nextSubs.y = p.y;
                // Keep a promoted side caption's narrowed width (else it falls back
                // to the default ~88% and can spill back over the speaker).
                if (typeof p.maxWidthPct === 'number') nextSubs.maxWidthPct = p.maxWidthPct;
                else delete nextSubs.maxWidthPct;
            } else if (p.position) {
                nextSubs.position = p.position;
                delete nextSubs.x;
                delete nextSubs.y;
                delete nextSubs.maxWidthPct;
            }
            const clips = state.framing.clips.map((c) =>
                c.captionPlacement ? { ...c, captionPlacement: undefined } : c
            );
            const nextFraming = { ...state.framing, subtitles: nextSubs, clips };
            return commitDrag(nextFraming);
        }
        case 'APPLY_CAPTION_ENHANCEMENTS': {
            // AI emoji + keyword pass. Merged into the captions as they are NOW,
            // not as they were when the request went out (it takes seconds, and
            // edits made meanwhile must survive). A re-run replaces the previous
            // AI picks instead of piling more on; emojis chosen by hand stay.
            const subs = state.framing.subtitles ?? action.fallback;
            if (!subs) return state;
            return withHistory({
                ...state.framing,
                subtitles: { ...subs, captions: applyEnhancements(subs.captions, action) },
                captionsInitialized: true,
            });
        }
        case 'SET_CAPTION_WORDS': {
            // Any edit from the transcript (text, emoji, hidden captions).
            // Retyping a phrase can change the word count, so the whole word
            // list is replaced, in one undo step.
            const subs = state.framing.subtitles;
            if (!subs || !Array.isArray(action.captions)) return state;
            return withHistory({
                ...state.framing,
                subtitles: { ...subs, captions: action.captions },
            });
        }
        case 'SPLIT_CLIP': {
            // Razor split: divide one clip into two adjacent independent clips
            // at a SOURCE frame inside it, so each half can get its own
            // layout/reframe. The clip is identified explicitly (a source frame
            // alone is ambiguous once clips can repeat/reorder).
            const { clipId, sourceFrame } = action;
            const clips = state.framing.clips;
            const idx = clips.findIndex((c) => c.id === clipId);
            if (idx === -1) return state;
            const c = clips[idx];
            if (sourceFrame - c.sourceStart < MIN_CLIP_LEN || c.sourceEnd - sourceFrame < MIN_CLIP_LEN) return state;
            const left = { ...c, sourceEnd: sourceFrame };
            const right = { ...c, sourceStart: sourceFrame, id: newClipId() };
            const next = [...clips.slice(0, idx), left, right, ...clips.slice(idx + 1)];
            return withHistory({ ...state.framing, clips: next });
        }
        case 'SET_CLIP_SOURCE': {
            // Per-clip trim/extend. Later clips ripple automatically (output
            // position is the running cursor in placedClips), so no neighbor edits.
            // Each edge is clamped against the clip's OTHER (original) edge — not
            // against the just-updated one — so the committed value matches the
            // drag preview (which clamps the same way) and one trim never shifts
            // the opposite edge.
            const dur = state.framing.source.durationFrames;
            let changed = false;
            const clips = state.framing.clips.map((c) => {
                if (c.id !== action.id) return c;
                let ss = c.sourceStart;
                let se = c.sourceEnd;
                if (action.sourceStart !== undefined) {
                    ss = Math.max(0, Math.min(action.sourceStart, c.sourceEnd - MIN_CLIP_LEN));
                }
                if (action.sourceEnd !== undefined) {
                    se = Math.min(dur, Math.max(action.sourceEnd, c.sourceStart + MIN_CLIP_LEN));
                }
                if (ss === c.sourceStart && se === c.sourceEnd) return c;
                changed = true;
                return { ...c, sourceStart: ss, sourceEnd: se };
            });
            return changed ? withHistory({ ...state.framing, clips }) : state;
        }
        case 'MOVE_CLIP': {
            // Reorder: array move (playback order == array order).
            const clips = [...state.framing.clips];
            const from = clips.findIndex((c) => c.id === action.id);
            if (from === -1) return state;
            const to = Math.max(0, Math.min(action.toIndex, clips.length - 1));
            if (from === to) return state;
            const [moved] = clips.splice(from, 1);
            clips.splice(to, 0, moved);
            return withHistory({ ...state.framing, clips });
        }
        case 'INSERT_CLIP': {
            // Insert / duplicate a slice of the same source after a given index.
            // action.clip is a TimelineClip without an id (the UI builds it,
            // typically by duplicating a neighbor's source range + framing).
            const clips = [...state.framing.clips];
            const at = Math.max(0, Math.min((action.afterIndex ?? clips.length - 1) + 1, clips.length));
            clips.splice(at, 0, { ...action.clip, id: newClipId() });
            return withHistory({ ...state.framing, clips });
        }
        case 'EXTEND_SOURCE': {
            // "Extend a clip": the backend already appended a section of the
            // ORIGINAL video onto the end of the padded editor source, so grow the
            // source duration, insert the new clip after the selected clip (or at
            // the end), and append the appended section's caption words to the
            // subtitle track so they render at the moment they're spoken.
            const { newDurationFrames, clip, afterClipId, words, faceTracks } = action;
            const framing = state.framing;
            const clips = [...framing.clips];
            let at = clips.length;
            if (action.atStart) {
                at = 0; // top "Extend a clip" button: prepend to the short
            } else if (afterClipId) {
                const idx = clips.findIndex((c) => c.id === afterClipId);
                if (idx !== -1) at = idx + 1;
            }
            // The server analyzed the appended frames with the same reframe
            // pipeline as the original clip (action.clips + action.faceTracks).
            // New face-track ids start at 0, so shift them past the existing
            // ones before merging. Falls back to a single plain-fill clip.
            const idBase = (framing.faceTracks || []).reduce((m, t) => Math.max(m, t.id + 1), 0);
            const inserted = (action.clips?.length ? action.clips : [clip]).map((c) => ({
                id: newClipId(),
                sourceStart: c.sourceStart,
                sourceEnd: c.sourceEnd,
                layout: c.layout || 'fill',
                trackedFaceIds: (c.trackedFaceIds || []).map((x) => x + idBase),
                cameraKeyframes: c.cameraKeyframes || [],
                manualCrop: null,
                ...(c.originalOffsetSec != null ? { originalOffsetSec: c.originalOffsetSec } : {}),
            }));
            clips.splice(at, 0, ...inserted);
            const nextFraming = {
                ...framing,
                source: { ...framing.source, durationFrames: newDurationFrames },
                clips,
                // Where each added section starts in the source. Speech does not
                // run on across these (see crossesSection in speechCleanup.js).
                sectionStarts: [...(framing.sectionStarts || []), clip.sourceStart],
            };
            if (Array.isArray(faceTracks) && faceTracks.length) {
                nextFraming.faceTracks = [
                    ...(framing.faceTracks || []),
                    ...faceTracks.map((t) => ({ ...t, id: t.id + idBase })),
                ];
            }
            if (nextFraming.subtitles && Array.isArray(words) && words.length) {
                nextFraming.subtitles = {
                    ...nextFraming.subtitles,
                    captions: [...(nextFraming.subtitles.captions || []), ...words],
                };
            }
            return withHistory(nextFraming);
        }
        case 'DELETE_CLIP': {
            // Remove a clip; the gap closes by ripple. Never empty the track.
            if (state.framing.clips.length <= 1) return state;
            const clips = state.framing.clips.filter((c) => c.id !== action.id);
            if (clips.length === state.framing.clips.length) return state;
            return withHistory({ ...state.framing, clips });
        }
        case 'CUT_SOURCE_RANGE': {
            // Remove one or more SOURCE ranges (transcript word-cut / speech
            // cleanup): split the owning clip(s) at the boundaries and drop the
            // covered middles. Batched into ONE history entry.
            const ranges = action.ranges ?? [];
            if (ranges.length === 0) return state;
            const before = totalClipSource(state.framing.clips);
            let clips = state.framing.clips;
            for (const r of ranges) clips = cutRangeFromClips(clips, r.startFrame, r.endFrame, newClipId);
            if (clips.length === 0) return state; // refuse cutting everything
            if (totalClipSource(clips) === before) return state; // nothing removed
            return withHistory({ ...state.framing, clips });
        }
        case 'RESTORE_SOURCE_RANGE': {
            // Bring back one or more removed SOURCE ranges (restore a single
            // removed word or pause from the transcript), without undoing any
            // other edit. Batched into ONE history entry.
            const ranges = action.ranges ?? [];
            if (ranges.length === 0) return state;
            const before = totalClipSource(state.framing.clips);
            let clips = state.framing.clips;
            for (const r of ranges) clips = restoreRangeToClips(clips, r.startFrame, r.endFrame, newClipId);
            if (totalClipSource(clips) === before) return state; // nothing restored
            return withHistory({ ...state.framing, clips });
        }
        case 'SET_TRANSITIONS':
            return withHistory({ ...state.framing, transitions: { ...state.framing.transitions, ...action.patch } });
        case 'SET_SOURCE_VOLUME':
            return withHistory({ ...state.framing, sourceVolume: action.volume });
        case 'ADD_TEXT_OVERLAY': {
            if ((state.framing.textOverlays || []).length >= 5) return state;
            return withHistory({
                ...state.framing,
                textOverlays: [...(state.framing.textOverlays || []), action.overlay],
            });
        }
        case 'UPDATE_TEXT_OVERLAY':
            return withHistory({
                ...state.framing,
                textOverlays: state.framing.textOverlays.map((o) =>
                    o.id === action.id ? { ...o, ...action.patch } : o
                ),
            });
        case 'REMOVE_TEXT_OVERLAY':
            return withHistory({
                ...state.framing,
                textOverlays: state.framing.textOverlays.filter((o) => o.id !== action.id),
            });
        // The graphics of an editing style (framing.look, see lib/editingStyle.ts).
        case 'SET_LOOK':
            return withHistory({ ...state.framing, look: { ...state.framing.look, ...action.patch } });
        case 'ADD_MOMENT':
            return withHistory({ ...state.framing, look: { ...state.framing.look, moments: [...state.framing.look.moments, action.moment] } });
        case 'UPDATE_MOMENT':
            return withHistory({
                ...state.framing,
                look: {
                    ...state.framing.look,
                    moments: state.framing.look.moments.map((m) => {
                        if (m.id !== action.id) return m;
                        const next = { ...m, ...action.patch };
                        // A graphic moved as a whole takes the timing of its parts along.
                        const by = next.startFrame - m.startFrame;
                        if (by && next.endFrame - m.endFrame === by) next.cues = (m.cues || []).map((c) => c + by);
                        return next;
                    }),
                },
            });
        case 'REMOVE_MOMENT':
            return withHistory({ ...state.framing, look: { ...state.framing.look, moments: state.framing.look.moments.filter((m) => m.id !== action.id) } });
        case 'ADD_OVERLAY':
            return withHistory({
                ...state.framing,
                overlays: [...(state.framing.overlays || []), action.item],
            });
        case 'REMOVE_OVERLAY':
            return withHistory({
                ...state.framing,
                overlays: (state.framing.overlays || []).filter((o) => o.id !== action.id),
            });
        case 'UPDATE_OVERLAY':
            return withHistory({
                ...state.framing,
                overlays: (state.framing.overlays || []).map((o) =>
                    o.id === action.id ? { ...o, ...action.patch } : o
                ),
            });
        case 'ADD_AUDIO':
            return withHistory({
                ...state.framing,
                audio: [...(state.framing.audio || []), action.item],
            });
        case 'REMOVE_AUDIO':
            return withHistory({
                ...state.framing,
                audio: (state.framing.audio || []).filter((a) => a.id !== action.id),
            });
        case 'SPLIT_AUDIO': {
            // Blade on the audio track: one block becomes two at an OUTPUT
            // frame. The right half advances trimBefore by the same amount so
            // its sound continues exactly where the left half stops. Each half
            // keeps only its outer fade. One history entry, so one undo.
            const { id, frame } = action;
            const list = state.framing.audio || [];
            const idx = list.findIndex((a) => a.id === id);
            if (idx === -1) return state;
            const a = list[idx];
            // A looping item restarts from trimBefore, so moving it would
            // change what the right half loops. Leave looping music whole.
            if (a.loop) return state;
            if (frame - a.startFrame < 2 || a.endFrame - frame < 2) return state;
            const left = { ...a, endFrame: frame, fadeOutSec: 0 };
            const right = {
                ...a,
                id: `${a.id.split('~')[0]}~${Date.now().toString(36)}`,
                startFrame: frame,
                trimBefore: (a.trimBefore || 0) + (frame - a.startFrame),
                fadeInSec: 0,
            };
            const next = [...list.slice(0, idx), left, right, ...list.slice(idx + 1)];
            return withHistory({ ...state.framing, audio: next });
        }
        case 'SET_AUDIO_VOLUMES':
            // Track mute/unmute: set several audio items' volume in ONE undo step.
            return withHistory({
                ...state.framing,
                audio: (state.framing.audio || []).map((a) =>
                    a.id in action.volumes ? { ...a, volume: action.volumes[a.id] } : a
                ),
            });
        case 'UPDATE_AUDIO':
            return withHistory({
                ...state.framing,
                audio: (state.framing.audio || []).map((a) =>
                    a.id === action.id ? { ...a, ...action.patch } : a
                ),
            });
        case 'TRACK_PERSON': {
            // Tracker click: in multi-panel layouts, reassign the clicked
            // panel; otherwise (fill/fit/manual) become a fill that follows
            // the clicked person
            const clips = state.framing.clips.map((c) => {
                if (c.id !== action.clipId) return c;
                // Multi-panel + screenshare/gameplay reassign the clicked panel
                // in place; only true single-crop layouts convert to a tracked fill
                if (['split', 'three', 'four', 'screenshare', 'gameplay'].includes(c.layout) && !c.manualCrop) {
                    const faceIds = [...(c.trackedFaceIds || [])];
                    // Fill any holes before the assigned panel so the array is
                    // dense — a sparse array serializes holes to null and fails
                    // schema validation.
                    for (let i = 0; i < action.panelIdx; i += 1) {
                        if (faceIds[i] === undefined) {
                            faceIds[i] = c.trackedFaceIds?.[0] ?? action.trackId;
                        }
                    }
                    faceIds[action.panelIdx] = action.trackId;
                    // Picking a new person for this tile returns it to auto-framing.
                    const crops = c.panelCrops?.map((p, i) => (i === action.panelIdx ? null : p));
                    return { ...c, trackedFaceIds: faceIds, panelCrops: crops?.some(Boolean) ? crops : null };
                }
                return {
                    ...c,
                    layout: 'fill',
                    trackedFaceIds: [action.trackId],
                    cameraKeyframes: action.cameraKeyframes || c.cameraKeyframes,
                    manualCrop: null,
                };
            });
            return withHistory({ ...state.framing, clips });
        }
        case 'UNDO': {
            if (state.past.length === 0) return state;
            const previous = state.past[state.past.length - 1];
            return {
                ...state,
                framing: previous,
                dirty: true,
                past: state.past.slice(0, -1),
                future: [state.framing, ...state.future],
            };
        }
        case 'REDO': {
            if (state.future.length === 0) return state;
            const [next, ...rest] = state.future;
            return {
                ...state,
                framing: next,
                dirty: true,
                past: [...state.past, state.framing],
                future: rest,
            };
        }
        case 'MARK_SAVED':
            // Edits made while the save was running are not in the saved framing.
            return { ...state, dirty: state.framing !== action.framing };
        default:
            return state;
    }
};

export default function useEditorState() {
    return useReducer(editorReducer, {
        framing: null,
        selectedIds: [],
        dirty: false,
        past: [],
        future: [],
    });
}

/** Panels per layout — keep in sync with ReframedVideo.tsx panelsForLayout. */
export const LAYOUT_PANELS = { fill: 1, fit: 1, split: 2, three: 3, four: 4, screenshare: 1, gameplay: 1 };

export const LAYOUT_LABEL = {
    fill: 'Fill',
    fit: 'Fit',
    split: 'Split',
    three: 'Three',
    four: 'Four',
    screenshare: 'ScreenShare',
    gameplay: 'Gameplay',
};

/**
 * Regenerate fill-layout camera keyframes by following one face track through
 * a segment (used when the user picks a different person to track). Mirrors
 * the pipeline's output shape; smoothing comes from smoothedFaceRect.
 */
export function buildFillKeyframes(framing, clip, trackId) {
    const track = framing.faceTracks.find((t) => t.id === trackId);
    if (!track) return [];
    const { width: srcW, height: srcH } = framing.source;
    const ar = framing.outputWidth / framing.outputHeight;
    const keyframes = [];
    // Fill rendering uses these baked keyframes instead of calling
    // smoothedFaceRect at draw time, so the clip range has to be applied HERE
    // or this path keeps the old whole-track zoom.
    const range = { from: clip.sourceStart, to: clip.sourceEnd };
    for (let frame = clip.sourceStart; frame < clip.sourceEnd; frame += 3) {
        const face = smoothedFaceRect(track, frame, range);
        if (!face) continue;
        const crop = cropForFace(face, ar, srcW, srcH);
        keyframes.push({
            frame,
            x: Number(crop.x.toFixed(4)),
            y: Number(crop.y.toFixed(4)),
            w: Number(crop.w.toFixed(4)),
            h: Number(crop.h.toFixed(4)),
        });
    }
    return keyframes;
}

/** Total source frames covered by the clip list (used to detect no-op cuts). */
function totalClipSource(clips) {
    return clips.reduce((acc, c) => acc + (c.sourceEnd - c.sourceStart), 0);
}

/**
 * Upgrade any loaded framing to v3: an ordered clips[] main track. v1/v2
 * (contiguous segments + cuts) are converted via framingToClips so the kept
 * content and order are preserved exactly. Legacy authority (segments, cuts,
 * clip in/out) is dropped to avoid a second source of truth for "what plays".
 */
export function normalizeFraming(framing) {
    // captionsOriginFrame is the immutable caption anchor. New clips carry it;
    // older files predate it, so default to the (pre-trim) clipInFrame so later
    // edits don't shift captions. Computed BEFORE clipInFrame is dropped.
    const captionsOriginFrame = framing.captionsOriginFrame ?? framing.clipInFrame ?? 0;
    const clips =
        Array.isArray(framing.clips) && framing.clips.length > 0
            ? framing.clips
            : framingToClips(framing);

    // Drop legacy fields (segments/cuts/clipIn/clipOut) — clips is authoritative.
    const { segments, cuts, clipInFrame, clipOutFrame, ...rest } = framing;
    void segments; void cuts; void clipInFrame; void clipOutFrame;

// --- Legacy track migration: broll[] -> overlays[], music -> audio[].
    // MOVE semantics (not copy) — the legacy field is cleared on the normalized
    // object so nothing double-renders once the new generic tracks exist.
    // Idempotent: once broll/music are cleared, re-running finds nothing left
    // to migrate and returns the same overlays/audio it was given.
    const migratedOverlays = (framing.broll ?? []).map((b) => ({
        id: b.id,
        kind: 'video',
        url: b.url,
        startFrame: b.startFrame,
        endFrame: b.endFrame,
        anchor: 'source',
        x: 0.5,
        y: 0.5,
        w: 1,
        h: 1,
        volume: 0,
        z: 0,
    }));
    const overlays = [...(framing.overlays ?? []), ...migratedOverlays];

    const migratedAudio = [];
    const legacyMusic = framing.music;
    if (legacyMusic && legacyMusic.url) {
        // Output-duration-anchored: music must span the whole (already
        // migrated) clip track, computed the same way the rest of the editor
        // derives total duration (EditorView.jsx uses outputDurationFrames the
        // same way, against EDITOR_FPS).
        const endFrame = Math.max(
            1,
            outputDurationFrames({ source: framing.source, clips }, EDITOR_FPS)
        );
        migratedAudio.push({
            id: `audio-${newClipId()}`,
            role: 'music',
            url: legacyMusic.url,
            startFrame: 0,
            endFrame,
            trimBefore: 0,
            volume: legacyMusic.volume ?? 0.15,
            loop: true,
            fadeInSec: 0,
            fadeOutSec: 0,
        });
    }
    const audio = [...(framing.audio ?? []), ...migratedAudio];

    return {
        ...rest,
        version: 3,
        clips,
        captionsOriginFrame,
        // Output canvas dimensions (clip aspect ratio). Older clips predate the
        // field and were all 9:16, so default to 1080x1920.
        outputWidth: framing.outputWidth ?? 1080,
        outputHeight: framing.outputHeight ?? 1920,
        subtitles: framing.subtitles ?? null,
        // True once captions have been explicitly enabled/disabled, so we don't
        // re-auto-enable a clip the user deliberately turned captions off on.
        captionsInitialized: framing.captionsInitialized ?? false,
        textOverlays: framing.textOverlays ?? [],
        // Legacy single-track fields, cleared by the migration above.
        music: null,
        broll: [],
        transitions: framing.transitions ?? { fadeIn: false, fadeOut: false, cutCrossfade: false },
        overlays,
        audio,
        // Carry the legacy "duck the original audio under music" knob — nulling
        // music above would otherwise silently snap source audio back to 100%.
        sourceVolume: framing.sourceVolume ?? framing.music?.originalVolume ?? 1,
    };
}

const CAPTION_DEFAULT_KEY = 'openshorts_caption_style_default';

const BUILTIN_CAPTION_STYLE = {
    position: 'bottom',
    style: {
        template: 'classic-pop',
        fontFamily: 'Inter',
        fontSize: 56,
        fontColor: '#FFFFFF',
        highlightColor: '#FFDD00',
        borderColor: '#000000',
        borderWidth: 3,
        bgColor: '#000000',
        bgOpacity: 0,
        animation: 'pop',
        captionAnimation: 'none',
        wordAnimation: 'none',
        emojiAnimation: 'pop-in',
    },
};

/**
 * Persist the current caption style+position as the user's default (E9, brand-template slice).
 * `enabled` records intent for new clips: true = auto-enable captions on first open,
 * false = "No caption", undefined = never chosen (legacy / no auto-enable).
 */
export function saveDefaultCaptionStyle(position, style, enabled = true) {
    writeJson(CAPTION_DEFAULT_KEY, { position, style, enabled });
}

export function loadDefaultCaptionStyle() {
    return readJson(CAPTION_DEFAULT_KEY, BUILTIN_CAPTION_STYLE);
}

/** Default caption styling for newly enabled captions (user default or built-in). */
export function defaultSubtitleConfig(captions) {
    const { position, style } = loadDefaultCaptionStyle();
    return { captions, position, style };
}
