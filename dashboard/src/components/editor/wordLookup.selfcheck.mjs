/**
 * Random check that the quick lookups give the same answers as edl.ts, which
 * exports use.
 * Run: `npm run test:lookup` (from dashboard/).
 */
import assert from 'node:assert';
import * as edl from '../../../../remotion/src/lib/edl.ts';
import * as quick from './wordLookup.js';

const int = (n) => Math.floor(Math.random() * n);
let asked = 0;
for (let run = 0; run < 1500; run++) {
    const share = run % 2; // every other project reuses footage
    let at = int(50);
    let clips = Array.from({ length: 1 + int(60) }, (_, i) => {
        const sourceStart = share ? int(5000) : at + int(3) * int(40);
        const sourceEnd = sourceStart + int(share ? 200 : 90) + (int(20) ? 1 : 0);
        at = sourceEnd;
        return { id: `c${i}`, sourceStart, sourceEnd };
    });
    if (int(2)) clips = clips.map((c) => [Math.random(), c]).sort((a, b) => a[0] - b[0]).map((x) => x[1]);
    const old = run % 25 === 0; // a project from before clip lists
    const configs = [24, 25, 29.97, 30, 60].map((fps) => (old
        ? {
            source: { fps }, trim: { startFrame: 10, endFrame: 4000 }, cuts: [{ startFrame: 100, endFrame: 200 }],
            segments: [{ id: 's', startFrame: 0, endFrame: 900, trackedFaceIds: [] }, { id: 't', startFrame: 900, endFrame: 4000, trackedFaceIds: [] }],
        }
        : { source: { fps }, clips }));
    const edges = old ? [10, 100, 200, 900, 4000] : clips.flatMap((c) => [c.sourceStart, c.sourceEnd]);
    for (let k = 0; k < 150; k++) {
        const framing = configs[int(configs.length)];
        const fps = [24, 30, 60][int(3)];
        const a = int(3) ? int(5400) - 100 : edges[int(edges.length)] - int(2) / 2;
        const b = a + int(40);
        assert.deepStrictEqual(quick.sourceToOutputAll(framing, a, fps), edl.sourceToOutputAll(framing, a, fps));
        assert.deepStrictEqual(quick.wordSourceToOutput(framing, a, b, fps), edl.wordSourceToOutput(framing, a, b, fps));
        asked += 1;
    }
}
console.log(`wordLookup.selfcheck: ${asked} lookups the same as edl.ts ✓`);
