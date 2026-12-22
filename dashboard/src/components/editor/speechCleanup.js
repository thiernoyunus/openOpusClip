/**
 * Speech cleanup detectors (Opus-style): scan the word-level transcript for
 * filler words and silent pauses and turn them into source-frame ranges. The
 * caller dispatches the combined list as a single CUT_SOURCE_RANGE so the whole
 * cleanup is one undo step (Undo restores the removed content).
 *
 * Captions are `{ text, startMs, endMs }` with ms relative to the ORIGINAL clip
 * start. A word maps to a source frame via
 * `captionsOriginFrame + round((ms/1000) * source.fps)` — the immutable origin,
 * NOT the mutable clipInFrame, so trimming the head doesn't misplace the cuts
 * (the same formula TranscriptPanel's wordToSource uses).
 */

/**
 * Common conversational fillers (lowercased, punctuation stripped before
 * matching). Multi-word phrases ("you know", "i mean") are matched verbatim;
 * their leading single tokens (um/uh/...) are also listed so a lone "um"
 * matches even when not part of a phrase.
 */
export const FILLER_WORDS = new Set([
    'um',
    'uh',
    'uhh',
    'umm',
    'er',
    'ah',
    'hmm',
    'like',
    'you know',
    'so',
    'basically',
    'actually',
    'literally',
    'right',
    'i mean',
    'kind of',
    'sort of',
]);

export const MIN_VISIBLE_PAUSE_MS = 180;

export function visibleTranscriptPauses(captions, thresholdMs = MIN_VISIBLE_PAUSE_MS) {
    if (!captions || captions.length < 2) return [];
    const pauses = [];
    for (let index = 0; index < captions.length - 1; index += 1) {
        const word = captions[index];
        const next = captions[index + 1];
        const gapMs = next.startMs - word.endMs;
        if (gapMs < thresholdMs) continue;
        pauses.push({
            index,
            startMs: word.endMs,
            endMs: next.startMs,
            durationMs: gapMs,
            label: `${(gapMs / 1000).toFixed(gapMs >= 1000 ? 1 : 2)}s`,
        });
    }
    return pauses;
}

/** Lowercase and strip surrounding/embedded punctuation so "Um," matches "um". */
function cleanWord(text) {
    return (text || '')
        .toLowerCase()
        .replace(/[^\p{L}\p{N}\s']/gu, '')
        .trim();
}

/** Word's [start, end] in SOURCE frames. */
function wordToSourceFrames(word, framing) {
    // Caption ms are anchored at the ORIGINAL clip start (captionsOriginFrame),
    // not the mutable clipInFrame — otherwise head-trimming shifts every cut.
    const origin = framing.captionsOriginFrame ?? framing.clipInFrame ?? 0;
    const fps = framing.source.fps;
    return {
        start: origin + Math.round((word.startMs / 1000) * fps),
        end: origin + Math.round((word.endMs / 1000) * fps),
    };
}

/**
 * Fillers that are almost never real words ("um", "uh"). They start ticked in
 * the Speech cleanup list. Everything else in FILLER_WORDS ("like", "so",
 * "right", "you know") is often a real word, so it starts unticked and the
 * user opts in per word.
 */
export const SURE_FILLERS = new Set(['um', 'uh', 'uhh', 'umm', 'er', 'ah', 'hmm']);

/**
 * Every filler occurrence in the transcript, in order:
 * `{ key, indices }` where key is the lowercased filler ("um", "you know")
 * and indices are the caption index(es) it covers (two for a phrase).
 * `isCut[i]` (optional) skips words already removed from the clip.
 */
export function findFillers(captions, isCut) {
    const found = [];
    if (!captions || captions.length === 0) return found;
    for (let i = 0; i < captions.length; i += 1) {
        if (isCut?.[i]) continue;
        const cleaned = cleanWord(captions[i].text);
        if (!cleaned) continue;
        // Look ahead one word so multi-word fillers ("you know", "i mean",
        // "kind of", "sort of") match — they can never match a single token.
        if (i < captions.length - 1 && !isCut?.[i + 1]) {
            const phrase = `${cleaned} ${cleanWord(captions[i + 1].text)}`;
            if (FILLER_WORDS.has(phrase)) {
                found.push({ key: phrase, indices: [i, i + 1] });
                i += 1; // consume both words of the phrase
                continue;
            }
        }
        if (FILLER_WORDS.has(cleaned)) found.push({ key: cleaned, indices: [i] });
    }
    return found;
}

/**
 * The fillers found, grouped per word with a count, most frequent first:
 * `[{ key, count, sure }]` for the Speech cleanup checklist.
 */
export function summarizeFillers(found) {
    const counts = new Map();
    found.forEach(({ key }) => counts.set(key, (counts.get(key) || 0) + 1));
    return [...counts.entries()]
        .map(([key, count]) => ({ key, count, sure: SURE_FILLERS.has(key) }))
        .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));
}

/**
 * Cuts for the found fillers whose word is in `chosen` (a Set of keys; all of
 * them when omitted). Each cut is padded by ~1 frame on each side (kept within
 * the clip bounds) so the trim feels clean.
 */
export function detectFillerCuts(captions, framing, chosen, isCut) {
    const clipIn = framing.clipInFrame ?? 0;
    const clipOut = framing.clipOutFrame ?? framing.source.durationFrames;
    const cuts = [];
    findFillers(captions, isCut).forEach(({ key, indices }) => {
        if (chosen && !chosen.has(key)) return;
        const { start } = wordToSourceFrames(captions[indices[0]], framing);
        const { end } = wordToSourceFrames(captions[indices[indices.length - 1]], framing);
        const startFrame = Math.max(clipIn, start - 1);
        const endFrame = Math.min(clipOut, end + 1);
        if (endFrame > startFrame) cuts.push({ startFrame, endFrame });
    });
    return cuts;
}

/**
 * Cuts for silent pauses: for each adjacent word pair, if the gap between them
 * exceeds `thresholdMs`, cut the gap (from the previous word's end to the next
 * word's start) in source frames, leaving a little room tone on each side so
 * the word's tail and the next onset aren't clipped. Inside a sentence the two
 * sides together leave ~0.1s of quiet, between sentences ~0.15s: the pace a
 * human editor cuts to (borrowed from Scarlet's dialogue-pass rules).
 */
const PAUSE_MARGIN_MS = 50;
const SENTENCE_PAUSE_MARGIN_MS = 75;
const SENTENCE_END = /[.!?…؟۔]["'”’)\]]*$/;
export function detectPauseCuts(captions, framing, thresholdMs = 300) {
    if (!captions || captions.length < 2) return [];
    const clipIn = framing.clipInFrame ?? 0;
    const clipOut = framing.clipOutFrame ?? framing.source.durationFrames;
    // Conversion base is the immutable caption origin; the cut is then clamped
    // to the CURRENT clip bounds [clipIn, clipOut].
    const origin = framing.captionsOriginFrame ?? clipIn;
    const fps = framing.source.fps;
    const cuts = [];
    for (let i = 0; i < captions.length - 1; i += 1) {
        const word = captions[i];
        const next = captions[i + 1];
        const gap = next.startMs - word.endMs;
        if (gap <= thresholdMs) continue;
        const margin = SENTENCE_END.test((word.text || '').trim()) ? SENTENCE_PAUSE_MARGIN_MS : PAUSE_MARGIN_MS;
        const gapStartMs = word.endMs + margin;
        const gapEndMs = next.startMs - margin;
        if (gapEndMs <= gapStartMs) continue;
        const startFrame = Math.max(clipIn, origin + Math.round((gapStartMs / 1000) * fps));
        const endFrame = Math.min(clipOut, origin + Math.round((gapEndMs / 1000) * fps));
        if (endFrame > startFrame) cuts.push({ startFrame, endFrame });
    }
    return cuts;
}
