// Run: npm run test:fonts
// The page must never wait for another server before it can be drawn.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';

const read = (file) => readFileSync(new URL(file, import.meta.url), 'utf8');
const css = read('../index.css') + read('./geist.css');

assert.doesNotMatch(css, /(@import|url\()[^;]*https?:/, 'styles must not load anything from another server');
assert.doesNotMatch(read('../../index.html'), /<(link|script)[^>]+https?:/, 'index.html must not wait for another server');

const files = [...css.matchAll(/url\('(\.\/[^']+\.woff2)'\)/g)].map((m) => m[1]);
assert.equal(files.length, 5);
for (const file of files) assert.ok(existsSync(new URL(file, import.meta.url)), `missing ${file}`);
console.log('fonts selfcheck passed');
