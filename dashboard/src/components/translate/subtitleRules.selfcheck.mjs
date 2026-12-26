/**
 * Assert-based self-check for the Translate editor's subtitle edits.
 * Run: `node src/components/translate/subtitleRules.selfcheck.mjs` (from dashboard/).
 */
import assert from 'node:assert';
import { findPattern, issues, mergeCues, replaceText } from './subtitleRules.js';

// Joining covers both subtitles, even when the first was moved past the second.
{
  const joined = mergeCues({ start: 20, end: 22, text: 'one' }, { start: 13, end: 15, text: 'two' });
  assert.deepStrictEqual([joined.start, joined.end, joined.text], [13, 22, 'one two']);
}

// Find works across the line break, and takes special characters literally.
assert.ok(findPattern('see the').test('came to SEE\nthe shaykh'));
assert.ok(!findPattern('a.c').test('abc'));
assert.strictEqual(replaceText('came to see\nthe shaykh', 'see the', 'meet the'), 'came to meet the shaykh');
assert.strictEqual(replaceText('the cost', 'cost', '$$5 $&'), 'the $$5 $&');
assert.strictEqual(replaceText('kept\nas is', 'other', 'x'), 'kept\nas is');

assert.deepStrictEqual(issues({ start: 0, end: 2, text: 'Fine' }), []);
assert.deepStrictEqual(issues({ start: 0, end: 0.5, text: 'Too fast to read this' }), ['Too fast to read', 'On screen too briefly']);

console.log('subtitleRules self-check passed');
