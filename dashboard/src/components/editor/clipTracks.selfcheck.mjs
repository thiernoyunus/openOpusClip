/**
 * Random check that the quick lookup in tracksInClip gives the same answer as
 * going through every face sample.
 * Run: `npm run test:tracks` (from dashboard/).
 */
import assert from 'node:assert';
import { tracksInClip } from './clipTracks.js';

function everySample(framing, clip) {
    const len = Math.max(1, clip.sourceEnd - clip.sourceStart);
    return framing.faceTracks
        .map((t) => {
            const inClip = t.samples.filter((s) => s.frame >= clip.sourceStart && s.frame < clip.sourceEnd);
            return { id: t.id, coverage: inClip.length / (len / 2) };
        })
        .filter((t) => t.coverage > 0.1)
        .sort((a, b) => b.coverage - a.coverage);
}

const int = (n) => Math.floor(Math.random() * n);
let found = 0;
for (let run = 0; run < 400; run++) {
    const total = 20 + int(3000);
    const faceTracks = Array.from({ length: int(6) }, (_, id) => {
        const from = int(total);
        const samples = [];
        for (let f = from; f < from + int(total); f += 1 + int(3)) samples.push({ frame: f });
        if (run % 4 === 0) samples.sort(() => Math.random() - 0.5); // out of order
        if (run % 5 === 0) samples.push(...samples.slice(0, 5)); // repeated frames
        return { id, samples };
    });
    const framing = { faceTracks };
    for (let k = 0; k < 40; k++) {
        const sourceStart = int(total);
        const clip = { sourceStart, sourceEnd: sourceStart + int(k % 2 ? 60 : total) };
        const want = everySample(framing, clip);
        assert.deepStrictEqual(tracksInClip(framing, clip), want);
        found += want.length;
    }
}
assert.ok(found > 1000, 'the random clips should contain faces');
assert.deepStrictEqual(tracksInClip(null, {}), []);
assert.deepStrictEqual(tracksInClip({ faceTracks: [] }, null), []);
console.log('clipTracks.selfcheck: all assertions passed ✓');
