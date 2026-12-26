/**
 * Assert-based self-check for the filler word list and per-word Restore.
 * Run: `npm run test:cleanup` (from dashboard/).
 */
import assert from 'node:assert';
import { findFillers, summarizeFillers, detectFillerCuts, detectPauseCuts, visibleTranscriptPauses } from './speechCleanup.js';
import { cutRangeFromClips, restoreRangeToClips } from './clipRestore.js';

const w = (text, startMs, endMs) => ({ text, startMs, endMs });
const words = [
    w('Um,', 0, 200), w('I', 300, 400), w('like', 400, 600), w('pizza', 600, 900),
    w('you', 1000, 1100), w('know', 1100, 1300), w('like', 1400, 1600), w('uh', 1700, 1800),
];

// Found per word with counts; "you know" counts as one phrase.
{
    const found = findFillers(words);
    assert.deepStrictEqual(found.map((f) => f.key), ['um', 'like', 'you know', 'like', 'uh']);
    const summary = summarizeFillers(found);
    assert.deepStrictEqual(summary[0], { key: 'like', count: 2, sure: false });
    assert.ok(summary.find((f) => f.key === 'um').sure);
}

// Words already removed aren't listed again.
{
    const isCut = words.map((_, i) => i === 2);
    assert.strictEqual(findFillers(words, isCut).filter((f) => f.key === 'like').length, 1);
}

// Only the ticked words become cuts.
{
    const framing = { captionsOriginFrame: 0, source: { fps: 30, durationFrames: 60 } };
    const cuts = detectFillerCuts(words, framing, new Set(['um', 'uh']));
    assert.strictEqual(cuts.length, 2);
    assert.deepStrictEqual(cuts[0], { startFrame: 0, endFrame: 7 });
}

// Restore: cut a hole out of one clip, then restore it -> one clip again.
const base = { layout: 'fill', trackedFaceIds: [0], cameraKeyframes: [], manualCrop: null };
let n = 0;
const makeId = () => `new-${n++}`;
const cut = (clips, a, b) => cutRangeFromClips(clips, a, b, makeId);
{
    const one = [{ ...base, id: 'a', sourceStart: 0, sourceEnd: 300 }];
    const holed = cut(one, 99, 121); // a padded filler cut
    assert.strictEqual(holed.length, 2);
    const back = restoreRangeToClips(holed, 100, 120, makeId); // the word itself
    assert.deepStrictEqual(back, one);
}

// Restore one word in the middle of a longer removed stretch.
{
    const one = [{ ...base, id: 'a', sourceStart: 0, sourceEnd: 300 }];
    const holed = cut(one, 100, 200);
    const back = restoreRangeToClips(holed, 140, 160, makeId);
    assert.deepStrictEqual(back.map((c) => [c.sourceStart, c.sourceEnd]), [[0, 100], [140, 160], [200, 300]]);
    assert.strictEqual(back[1].layout, 'fill');
}

// Restore the start of a removed stretch grows the clip before it.
{
    const one = [{ ...base, id: 'a', sourceStart: 0, sourceEnd: 300 }];
    const back = restoreRangeToClips(cut(one, 100, 200), 101, 130, makeId);
    assert.deepStrictEqual(back.map((c) => [c.sourceStart, c.sourceEnd]), [[0, 130], [200, 300]]);
}

// Different layouts either side: the hole fills, but the clips stay separate.
{
    const clips = [
        { ...base, id: 'a', sourceStart: 0, sourceEnd: 100 },
        { ...base, id: 'b', layout: 'split', sourceStart: 120, sourceEnd: 300 },
    ];
    const back = restoreRangeToClips(clips, 100, 120, makeId);
    assert.deepStrictEqual(back.map((c) => [c.sourceStart, c.sourceEnd]), [[0, 120], [120, 300]]);
}

// A separately removed short word right next to it stays removed.
{
    const clips = [
        { ...base, id: 'a', sourceStart: 0, sourceEnd: 100 },
        { ...base, id: 'b', sourceStart: 120, sourceEnd: 300 },
    ];
    const back = restoreRangeToClips(clips, 103, 119, makeId);
    assert.deepStrictEqual(back.map((c) => [c.sourceStart, c.sourceEnd]), [[0, 100], [103, 300]]);
}

// Nothing removed there: unchanged.
{
    const one = [{ ...base, id: 'a', sourceStart: 0, sourceEnd: 300 }];
    assert.strictEqual(restoreRangeToClips(one, 10, 20, makeId), one);
}

// Pause cuts leave ~0.1s of air inside a sentence, ~0.15s after a sentence end.
{
    const framing = { captionsOriginFrame: 0, source: { fps: 100, durationFrames: 1000 } };
    const cuts = detectPauseCuts([w('so', 0, 500), w('then', 1500, 1800), w('done.', 1800, 2000), w('Next', 3000, 3300)], framing, 300);
    assert.deepStrictEqual(cuts, [{ startFrame: 55, endFrame: 145 }, { startFrame: 208, endFrame: 293 }]);
}

// Arabic/Urdu sentence ends get the sentence margin too.
{
    const framing = { captionsOriginFrame: 0, source: { fps: 100, durationFrames: 1000 } };
    assert.deepStrictEqual(detectPauseCuts([w('لماذا؟', 0, 500), w('لأن', 1500, 1800)], framing, 300), [{ startFrame: 57, endFrame: 143 }]);
}

// A gap of exactly the chosen length stays: the setting says "longer than".
{
    const framing = { captionsOriginFrame: 0, source: { fps: 100, durationFrames: 1000 } };
    assert.deepStrictEqual(detectPauseCuts([w('so', 0, 500), w('then', 800, 900)], framing, 300), []);
}

// An added section starts at frame 200: the footage before it is no pause, and
// words either side of it are not one phrase.
{
    const framing = { captionsOriginFrame: 0, sectionStarts: [200], source: { fps: 30, durationFrames: 500 } };
    const across = [w('you', 1000, 1100), w('know', 6700, 6900), w('this', 8000, 8200)];
    assert.deepStrictEqual(visibleTranscriptPauses(across, framing).map((p) => p.index), [1]);
    assert.strictEqual(detectPauseCuts(across, framing).length, 1);
    assert.deepStrictEqual(detectFillerCuts(across, framing), []);
}

console.log('speechCleanup selfcheck: ok');
