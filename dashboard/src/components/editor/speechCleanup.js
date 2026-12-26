/**
 * Speech cleanup detectors (Opus-style): scan the word-level transcript for
 * filler words and silent pauses and turn them into source-frame ranges. The
 * caller dispatches the combined list as a single CUT_SOURCE_RANGE so the whole
 * cleanup is one undo step (Undo restores the removed content).
 *
 * Captions are `{ text, startMs, endMs }` with ms relative to the ORIGINAL clip
 * start. A word maps to a source frame via
 * `captionsOriginFrame + round((ms/1000) * source.fps)` — the immutable origin,
 * so trimming the head doesn't misplace the cuts (the same formula
 * TranscriptPanel's wordToSource uses).
 */

/**
 * Common conversational fillers (lowercased, punctuation stripped before
 * matching). Multi-word phrases ("you know", "i mean") are matched verbatim.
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

/** Word's [start, end] in SOURCE frames. */
function wordToSourceFrames(word, framing) {
    const origin = framing.captionsOriginFrame;
    const fps = framing.source.fps;
    return {
        start: origin + Math.round((word.startMs / 1000) * fps),
        end: origin + Math.round((word.endMs / 1000) * fps),
    };
}

/**
 * Whether an added section ("Extend a clip") starts between two neighbouring
 * words. Sections sit back to back in the source file but come from different
 * parts of the original video, so the words don't follow each other and the
 * footage between them is not a pause.
 */
function crossesSection(word, next, framing) {
    if (!framing?.sectionStarts?.length) return false;
    const mid = (w) => {
        const { start, end } = wordToSourceFrames(w, framing);
        return (start + end) / 2;
    };
    return framing.sectionStarts.some((f) => mid(word) < f && mid(next) >= f);
}

export function visibleTranscriptPauses(captions, framing, thresholdMs = MIN_VISIBLE_PAUSE_MS) {
    if (!captions || captions.length < 2) return [];
    const pauses = [];
    for (let index = 0; index < captions.length - 1; index += 1) {
        const word = captions[index];
        const next = captions[index + 1];
        const gapMs = next.startMs - word.endMs;
        if (gapMs < thresholdMs || crossesSection(word, next, framing)) continue;
        pauses.push({
            index,
            startMs: word.endMs,
            endMs: next.startMs,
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
 * `isCut[i]` (optional) skips words already removed from the clip; `framing`
 * (optional) keeps a phrase from spanning two added sections.
 */
export function findFillers(captions, isCut, framing) {
    const found = [];
    if (!captions || captions.length === 0) return found;
    for (let i = 0; i < captions.length; i += 1) {
        if (isCut?.[i]) continue;
        const cleaned = cleanWord(captions[i].text);
        if (!cleaned) continue;
        // Look ahead one word so multi-word fillers ("you know", "i mean",
        // "kind of", "sort of") match — they can never match a single token.
        if (i < captions.length - 1 && !isCut?.[i + 1] && !crossesSection(captions[i], captions[i + 1], framing)) {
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
 * the source) so the trim feels clean.
 */
export function detectFillerCuts(captions, framing, chosen, isCut) {
    const cuts = [];
    findFillers(captions, isCut, framing).forEach(({ key, indices }) => {
        if (chosen && !chosen.has(key)) return;
        const { start } = wordToSourceFrames(captions[indices[0]], framing);
        const { end } = wordToSourceFrames(captions[indices[indices.length - 1]], framing);
        const startFrame = Math.max(0, start - 1);
        const endFrame = Math.min(framing.source.durationFrames, end + 1);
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
    const cuts = [];
    for (const pause of visibleTranscriptPauses(captions, framing, thresholdMs)) {
        if (pause.endMs - pause.startMs <= thresholdMs) continue;
        const text = (captions[pause.index].text || '').trim();
        const margin = SENTENCE_END.test(text) ? SENTENCE_PAUSE_MARGIN_MS : PAUSE_MARGIN_MS;
        const { start, end } = wordToSourceFrames(
            { startMs: pause.startMs + margin, endMs: pause.endMs - margin },
            framing
        );
        const startFrame = Math.max(0, start);
        const endFrame = Math.min(framing.source.durationFrames, end);
        if (endFrame > startFrame) cuts.push({ startFrame, endFrame });
    }
    return cuts;
}
