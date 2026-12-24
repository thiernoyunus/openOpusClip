// Run with: node --test electron/package-both.test.js
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const yaml = require('js-yaml');
const { collect, mergeMetadata } = require('./scripts/package-both');

const file = (arch, ext) => ({ url: `openOpusClip-1.0.28-${arch}.${ext}`, sha512: `${arch}-${ext}==`, size: 1 });
const info = (arch, releaseDate) => ({
  version: '1.0.28',
  files: [file(arch, 'zip'), file(arch, 'dmg')],
  path: file(arch, 'zip').url,
  sha512: file(arch, 'zip').sha512,
  releaseDate,
});
// The layout of the published v1.0.28 latest-mac.yml, from a single run.
const expected = {
  version: '1.0.28',
  files: [file('x64', 'zip'), file('arm64', 'zip'), file('x64', 'dmg'), file('arm64', 'dmg')],
  path: file('x64', 'zip').url,
  sha512: file('x64', 'zip').sha512,
  releaseDate: '2026-12-22T21:43:01.995Z',
};

test('collects both runs into the layout a single run leaves', (t) => {
  const dist = fs.mkdtempSync(path.join(os.tmpdir(), 'package-both-'));
  t.after(() => fs.rmSync(dist, { recursive: true, force: true }));
  const app = { x64: 'mac', arm64: 'mac-arm64' };
  const dates = { x64: '2026-12-22T21:43:01.995Z', arm64: '2026-12-22T21:40:00.000Z' };
  for (const arch of ['x64', 'arm64']) {
    const dir = path.join(dist, arch);
    fs.mkdirSync(path.join(dir, app[arch]), { recursive: true });
    fs.writeFileSync(path.join(dir, app[arch], 'app'), arch);
    for (const ext of ['zip', 'dmg']) fs.writeFileSync(path.join(dir, file(arch, ext).url), arch);
    fs.writeFileSync(path.join(dir, 'builder-debug.yml'), '');
    fs.writeFileSync(path.join(dir, 'latest-mac.yml'), yaml.dump(info(arch, dates[arch])));
  }
  // Left over from an earlier release run: must be replaced, not merged into.
  fs.mkdirSync(path.join(dist, 'mac'));
  fs.writeFileSync(path.join(dist, 'mac', 'old'), '');

  collect(dist);

  assert.deepEqual(yaml.load(fs.readFileSync(path.join(dist, 'latest-mac.yml'), 'utf8')), expected);
  assert.deepEqual(fs.readdirSync(path.join(dist, 'mac')), ['app']);
  assert.deepEqual(fs.readdirSync(dist).sort(), [
    'latest-mac.yml', 'mac', 'mac-arm64', ...expected.files.map((f) => f.url),
  ].sort());
});

test('refuses metadata that would leave one Mac type unable to update', () => {
  assert.throws(() => mergeMetadata([info('x64'), info('x64')]), /arm64|x64/);
  assert.throws(() => mergeMetadata([info('x64'), { ...info('arm64'), files: [file('arm64', 'dmg')] }]), /arm64 zip/);
  assert.throws(() => mergeMetadata([info('x64'), { ...info('arm64'), version: '1.0.27' }]), /versions differ/);
});
