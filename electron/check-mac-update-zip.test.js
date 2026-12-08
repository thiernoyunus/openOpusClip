// Run with: node --test electron/check-mac-update-zip.test.js
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const config = require('./electron-builder');

const ONE_GIB = 1024 ** 3;
let Packager;
try {
  ({ Packager } = require('app-builder-lib/out/packager'));
} catch (err) {
  if (err.code !== 'MODULE_NOT_FOUND') throw err;
}

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openopusclip-zip-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function sparseFile(filename, size) {
  fs.writeFileSync(filename, '');
  fs.truncateSync(filename, size);
  return filename;
}

function event(file, arch, platform = 'mac', target = 'zip') {
  return { file, arch, packager: { platform: { name: platform } }, target: { name: target } };
}

test('accepts both Mac architectures strictly below 1 GiB', async (t) => {
  const root = fixture(t);
  for (const arch of ['arm64', 'x64']) {
    const zip = sparseFile(path.join(root, `${arch}.zip`), ONE_GIB - 1);
    await config.artifactBuildCompleted(event(zip, arch));
    assert.equal(fs.statSync(zip).size, ONE_GIB - 1);
  }
});

test('rejects either Mac architecture at or above the exact boundary', async (t) => {
  const root = fixture(t);
  for (const arch of ['arm64', 'x64']) {
    for (const size of [ONE_GIB, ONE_GIB + 1]) {
      const zip = sparseFile(path.join(root, `${arch}.zip`), size);
      await assert.rejects(
        config.artifactBuildCompleted(event(zip, arch)),
        (error) => error.message.includes(`${arch}.zip`) &&
          error.message.includes(String(size)) &&
          error.message.includes('smaller than 1073741824 bytes')
      );
      assert.equal(fs.statSync(zip).size, size);
    }
  }
});

test('checks the ZIP before its blockmap can be announced', async (t) => {
  const root = fixture(t);
  const zip = sparseFile(path.join(root, 'openOpusClip-arm64.zip'), ONE_GIB);
  const blockmap = sparseFile(`${zip}.blockmap`, 12);
  await assert.rejects(config.artifactBuildCompleted(event(blockmap, 'arm64')), /1 GiB/);
  fs.truncateSync(zip, ONE_GIB - 1);
  await config.artifactBuildCompleted(event(blockmap, 'arm64'));
  assert.equal(fs.statSync(blockmap).size, 12);
});

test('electron-builder does not announce an oversized ZIP or blockmap', { skip: !Packager }, async (t) => {
  const root = fixture(t);
  const zip = sparseFile(path.join(root, 'openOpusClip-x64.zip'), ONE_GIB);
  const blockmap = sparseFile(`${zip}.blockmap`, 12);
  const builder = new Packager({ projectDir: __dirname });
  builder.eventEmitter.on('artifactBuildCompleted', config.artifactBuildCompleted, 'user');
  let announced = 0;
  builder.onArtifactCreated(() => { announced += 1; });

  await assert.rejects(builder.emitArtifactBuildCompleted(event(blockmap, 'x64')), /1 GiB/);
  await assert.rejects(builder.emitArtifactBuildCompleted(event(zip, 'x64')), /1 GiB/);
  assert.equal(announced, 0);
  fs.truncateSync(zip, ONE_GIB - 1);
  await builder.emitArtifactBuildCompleted(event(blockmap, 'x64'));
  await builder.emitArtifactBuildCompleted(event(zip, 'x64'));
  assert.equal(announced, 2);
});

test('fails closed if the Mac ZIP is missing', async (t) => {
  const root = fixture(t);
  await assert.rejects(
    config.artifactBuildCompleted(event(path.join(root, 'missing.zip.blockmap'), 'x64')),
    { code: 'ENOENT' }
  );
});

test('does not inspect Windows or non-ZIP Mac artifacts', async () => {
  await config.artifactBuildCompleted(event('/missing/windows.zip', 'x64', 'windows'));
  await config.artifactBuildCompleted(event('/missing/macos.dmg', 'arm64', 'mac', 'dmg'));
});

test('the ZIP limit still applies when notarization is deliberately skipped', async (t) => {
  const root = fixture(t);
  const zip = sparseFile(path.join(root, 'local.zip'), ONE_GIB);
  const key = 'OPENSHORTS_SKIP_NOTARIZE';
  const previous = process.env[key];
  try {
    process.env[key] = '1';
    delete require.cache[require.resolve('./electron-builder')];
    const unsignedConfig = require('./electron-builder');
    await assert.rejects(unsignedConfig.artifactBuildCompleted(event(zip, 'arm64')), /1 GiB/);
  } finally {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
    delete require.cache[require.resolve('./electron-builder')];
  }
});
