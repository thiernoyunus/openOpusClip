const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const { test, mock } = require('node:test');

const configPath = require.resolve('./prepackaged-notarized.config.cjs');
const event = (app = '/tmp/openOpusClip.app') => ({
  file: '/tmp/openOpusClip-1.0.24-arm64.dmg',
  target: { name: 'dmg' },
  packager: { packagerOptions: { prepackaged: app } },
});

function freshConfig() {
  delete require.cache[configPath];
  return require(configPath);
}

test('validates the exact prepackaged app and never configures signing', async () => {
  const run = mock.method(childProcess, 'execFileSync', () => {});
  try {
    const config = freshConfig();
    assert.equal(config.mac.identity, null);
    assert.equal(config.mac.notarize, false);
    assert.equal(config.dmg.sign, false);
    await config.artifactBuildCompleted(event());
    assert.deepEqual(run.mock.calls[0].arguments.slice(0, 2), [
      'xcrun', ['stapler', 'validate', '/tmp/openOpusClip.app'],
    ]);
    await config.afterAllArtifactBuild();
  } finally {
    mock.restoreAll();
  }
});

test('rejects missing, wrong, or unnotarized apps even with the usual skip flag', async () => {
  const run = mock.method(childProcess, 'execFileSync', () => { throw new Error('invalid ticket'); });
  const previous = process.env.OPENSHORTS_SKIP_NOTARIZE;
  process.env.OPENSHORTS_SKIP_NOTARIZE = '1';
  try {
    const config = freshConfig();
    await assert.rejects(config.afterAllArtifactBuild(), /No prepackaged/);
    await assert.rejects(config.artifactBuildCompleted(event('relative/openOpusClip.app')), /prepackaged/);
    await assert.rejects(config.artifactBuildCompleted(event('/tmp/other.app')), /prepackaged/);
    await assert.rejects(config.artifactBuildCompleted(event()), /invalid ticket/);
    await assert.rejects(config.afterAllArtifactBuild(), /No prepackaged/);
    assert.equal(run.mock.callCount(), 1);
  } finally {
    if (previous === undefined) delete process.env.OPENSHORTS_SKIP_NOTARIZE;
    else process.env.OPENSHORTS_SKIP_NOTARIZE = previous;
    mock.restoreAll();
  }
});
