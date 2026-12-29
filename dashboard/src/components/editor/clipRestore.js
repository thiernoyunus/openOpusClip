/**
 * Cutting source ranges out of the clip list and restoring them (the per-word
 * "Restore" in the transcript). Kept apart from useEditorState so it can be
 * checked with plain node.
 */

export const MIN_CLIP_LEN = 2; // frames — keeps every clip seekable / non-degenerate

// Frames of slack when a restored range meets a kept clip: filler cuts are
// padded by one frame each side, so restoring the word itself should close
// that 1-frame sliver too. Kept at 1 so a separately removed short word right
// next to it (always more than a frame long) is never brought back with it.
const RESTORE_SNAP = 1;

/**
 * Remove a SOURCE range [a, b) from a clip list: split each overlapping clip at
 * the boundaries and drop the covered middle. Preserves order; the first
 * survivor of a split keeps the original id (selection stability), the second
 * gets a fresh one from `makeId`. Clips touched by nothing pass through unchanged.
 */
export function cutRangeFromClips(clips, a, b, makeId) {
    if (b <= a) return clips;
    const next = [];
    for (const c of clips) {
        const lo = Math.max(c.sourceStart, a);
        const hi = Math.min(c.sourceEnd, b);
        if (hi <= lo) { next.push(c); continue; } // no overlap
        const survivors = [];
        if (lo - c.sourceStart >= MIN_CLIP_LEN) survivors.push({ ...c, sourceEnd: lo });
        if (c.sourceEnd - hi >= MIN_CLIP_LEN) survivors.push({ ...c, sourceStart: hi });
        survivors.forEach((s, i) => next.push(i === 0 ? { ...s, id: c.id } : { ...s, id: makeId() }));
    }
    return next;
}

/** Two clips that differ only in which source frames they play. */
function sameLook(a, b) {
    const strip = ({ id, sourceStart, sourceEnd, ...rest }) => {
        void id; void sourceStart; void sourceEnd;
        return JSON.stringify(rest);
    };
    return strip(a) === strip(b);
}

/**
 * Put a removed SOURCE range [a, b) back into the clip list (the reverse of
 * cutRangeFromClips, for one word or pause). Every hole inside [a, b) is
 * filled: by growing the kept clip that ends right before it, or the one that
 * starts right after it, or both at once (merged back into one clip when they
 * were split from the same clip), else by a new clip placed between them.
 * `makeId` gives the id for such a new clip.
 */
export function restoreRangeToClips(clips, a, b, makeId) {
    if (b <= a || clips.length === 0) return clips;
    let next = clips;
    for (let guard = 0; guard < 64; guard += 1) {
        // First frame span inside [a, b) that no clip plays.
        const sorted = [...next].sort((x, y) => x.sourceStart - y.sourceStart);
        let cursor = a;
        let hole = null;
        for (const c of sorted) {
            if (c.sourceEnd <= cursor) continue;
            if (c.sourceStart > cursor) { hole = [cursor, Math.min(b, c.sourceStart)]; break; }
            cursor = c.sourceEnd;
            if (cursor >= b) break;
        }
        if (!hole && cursor < b) hole = [cursor, b];
        if (!hole || hole[1] <= hole[0]) return next;
        const [g0, g1] = hole;

        // Kept neighbours on each side of the hole, in source order.
        let left = -1;
        let right = -1;
        next.forEach((c, i) => {
            if (c.sourceEnd <= g0 && (left === -1 || c.sourceEnd > next[left].sourceEnd)) left = i;
            if (c.sourceStart >= g1 && (right === -1 || c.sourceStart < next[right].sourceStart)) right = i;
        });
        const snapLeft = left !== -1 && g0 - next[left].sourceEnd <= RESTORE_SNAP;
        const snapRight = right !== -1 && next[right].sourceStart - g1 <= RESTORE_SNAP;
        const adjacent = left !== -1 && right === left + 1;
        const out = [...next];
        if (snapLeft && snapRight && adjacent && sameLook(next[left], next[right])) {
            // The hole was cut out of one clip: heal it back into one.
            out[left] = { ...next[left], sourceEnd: next[right].sourceEnd };
            out.splice(right, 1);
        } else if (snapLeft) {
            const end = snapRight && adjacent ? next[right].sourceStart : g1;
            out[left] = { ...next[left], sourceEnd: end };
        } else if (snapRight) {
            out[right] = { ...next[right], sourceStart: g0 };
        } else {
            // A word in the middle of a longer removed stretch: it comes back
            // as its own short clip, looking like the clip it was cut from.
            const look = next[left] ?? next[right];
            const at = left !== -1 ? left + 1 : right !== -1 ? right : out.length;
            out.splice(at, 0, { ...look, id: makeId(), sourceStart: g0, sourceEnd: g1 });
        }
        next = out;
    }
    return next;
}
