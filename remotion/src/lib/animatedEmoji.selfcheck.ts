/**
 * Tiny assert-based self-check for the animated-emoji lookup. No framework.
 * Run: `node remotion/src/lib/animatedEmoji.selfcheck.ts` (Node >= 22.18 strips the types on its own; 22.6-22.17 need --experimental-strip-types).
 */
import assert from "node:assert";
import rows from "./animatedEmojiData.ts";
import { animatedSlug } from "./animatedEmoji.ts";

// The generated snapshot is non-empty and every row is well formed.
assert.ok(rows.length > 800, "expected ~880 animated emoji");
for (const [slug, char] of rows) {
  assert.match(slug, /^[0-9a-f]+(_[0-9a-f]+)*$/, `bad slug: ${slug}`);
  assert.ok(char.length > 0, `bad row: ${slug}`);
}

// Known-animated emoji resolve to their CDN slug.
assert.strictEqual(animatedSlug("🔥"), "1f525");
assert.strictEqual(animatedSlug("😀"), "1f600");

// Emoji Google has NOT animated fall back to null so callers draw the plain
// character instead. (Only 4 flags are animated; Brazil is not one of them.)
assert.strictEqual(animatedSlug("🇧🇷"), null);
assert.strictEqual(animatedSlug(undefined), null);
assert.strictEqual(animatedSlug(""), null);

// The same emoji written with and without the trailing variation selector
// (U+FE0F) must find the same artwork.
assert.strictEqual(animatedSlug("☺️"), animatedSlug("☺"));
assert.ok(animatedSlug("☺") !== null, "variation-selector fallback broke");

console.log(`animatedEmoji selfcheck OK (${rows.length} emoji)`);
