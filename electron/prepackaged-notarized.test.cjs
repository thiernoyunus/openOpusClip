const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, mock } = require('node:test');
const { writeMacUpdateConfig } = require('./scripts/mac-update-config');

const configPath = require.resolve('./prepackaged-notarized.config.cjs');
const event = (app = '/tmp/openOpusClip.app') => ({
  file: '/tmp/openOpusClip-1.0.24-arm64.dmg',
  target: { name: 'dmg' },
  packager: { packagerOptions: { prepackaged: app } },
});

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openopusclip-prepackaged-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = path.join(root, 'openOpusClip.app');
  fs.mkdirSync(path.join(app, 'Contents', 'Resources'), { recursive: true });
  writeMacUpdateConfig({ appOutDir: root, packager: { appInfo: {
    productFilename: 'openOpusClip', updaterCacheDirName: 'openopusclip-desktop-updater',
  } } });
  return app;
}

function freshConfig() {
  delete require.cache[configPath];
  return require(configPath);
}

test('validates the exact prepackaged app and never configures signing', async (t) => {
  const app = fixture(t);
  const run = mock.method(childProcess, 'execFileSync', () => {});
  try {
    const config = freshConfig();
    assert.equal(config.mac.identity, null);
    assert.equal(config.mac.notarize, false);
    assert.equal(config.dmg.sign, false);
    await config.artifactBuildCompleted(event(app));
    assert.deepEqual(run.mock.calls[0].arguments.slice(0, 2), [
      'xcrun', ['stapler', 'validate', app],
    ]);
    await config.afterAllArtifactBuild();
  } finally {
    mock.restoreAll();
  }
});

test('rejects missing, wrong, or unnotarized apps even with the usual skip flag', async (t) => {
  const app = fixture(t);
  const run = mock.method(childProcess, 'execFileSync', () => { throw new Error('invalid ticket'); });
  const previous = process.env.OPENSHORTS_SKIP_NOTARIZE;
  process.env.OPENSHORTS_SKIP_NOTARIZE = '1';
  try {
    const config = freshConfig();
    await assert.rejects(config.afterAllArtifactBuild(), /No prepackaged/);
    await assert.rejects(config.artifactBuildCompleted(event('relative/openOpusClip.app')), /prepackaged/);
    await assert.rejects(config.artifactBuildCompleted(event('/tmp/other.app')), /prepackaged/);
    await assert.rejects(config.artifactBuildCompleted(event(app)), /invalid ticket/);
    await assert.rejects(config.afterAllArtifactBuild(), /No prepackaged/);
    assert.equal(run.mock.callCount(), 1);
  } finally {
    if (previous === undefined) delete process.env.OPENSHORTS_SKIP_NOTARIZE;
    else process.env.OPENSHORTS_SKIP_NOTARIZE = previous;
    mock.restoreAll();
  }
});

test('refuses to wrap a signed app when its update settings are missing or invalid', async (t) => {
  const app = fixture(t);
  const settings = path.join(app, 'Contents', 'Resources', 'app-update.yml');
  const run = mock.method(childProcess, 'execFileSync', () => {});
  try {
    const config = freshConfig();
    fs.unlinkSync(settings);
    await assert.rejects(config.artifactBuildCompleted(event(app)), /Mac update settings/);
    fs.writeFileSync(settings, 'provider: github\nowner: wrong\n');
    await assert.rejects(config.artifactBuildCompleted(event(app)), /Invalid Mac update settings/);
    assert.equal(run.mock.callCount(), 0);
  } finally {
    mock.restoreAll();
  }
});
