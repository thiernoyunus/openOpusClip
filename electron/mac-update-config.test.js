// Run with: node --test electron/mac-update-config.test.js
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const EventEmitter = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const { test, mock } = require('node:test');
const config = require('./electron-builder');
const { validateMacUpdateConfig, updateFeed } = require('./scripts/mac-update-config');
const { Arch } = require('builder-util');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openopusclip-update-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = path.join(root, 'openOpusClip.app');
  const resources = path.join(app, 'Contents', 'Resources');
  fs.mkdirSync(path.join(resources, 'stage', 'python'), { recursive: true });
  const context = { electronPlatformName: 'darwin', appOutDir: root, arch: Arch.arm64,
    packager: { appInfo: { productFilename: 'openOpusClip', updaterCacheDirName: 'openopusclip-desktop-updater' } } };
  return { root, app, resources, context };
}

function packagedUpdater(f) {
  const load = Module._load;
  Module._load = function(request, parent, isMain) {
    if (request === 'electron') return { autoUpdater: new EventEmitter() };
    return load.call(this, request, parent, isMain);
  };
  try {
    const { MacUpdater } = require('electron-updater/out/MacUpdater');
    const updater = new MacUpdater(updateFeed, {
      version: '1.0.24', name: 'openOpusClip', isPackaged: true,
      appUpdateConfigPath: path.join(f.resources, 'app-update.yml'), baseCachePath: f.root,
    });
    updater.logger = null;
    updater.disableDifferentialDownload = true;
    const contents = Buffer.from('local test update');
    const info = { url: 'update.zip', sha512: crypto.createHash('sha512').update(contents).digest('base64') };
    updater.updateInfoAndProvider = {
      info: { version: '1.0.25', files: [info] },
      provider: { resolveFiles: () => [{ url: new URL('https://example.invalid/update.zip'), info }] },
    };
    let downloads = 0;
    updater.httpExecutor = { download: async (_url, destination) => { downloads++; fs.writeFileSync(destination, contents); } };
    updater.updateDownloaded = async () => {}; // Do not start the native installer in a test.
    return { updater, downloads: () => downloads, contents };
  } finally {
    Module._load = load;
  }
}

test('actual Mac updater fails without the packaged settings and downloads with them', async (t) => {
  const f = fixture(t);
  const missing = packagedUpdater(f);
  await assert.rejects(missing.updater.downloadUpdate(), { code: 'ENOENT' });
  assert.equal(missing.downloads(), 0);

  await config.afterPack(f.context);
  const present = packagedUpdater(f);
  const [file] = await present.updater.downloadUpdate();
  assert.equal(present.downloads(), 1);
  assert.deepEqual(fs.readFileSync(file), present.contents);
  assert.equal(present.updater.downloadedUpdateHelper.cacheDir, path.join(f.root, 'openopusclip-desktop-updater'));
});

test('dir builds supply settings and prepackaged artifacts reject missing or invalid settings', async (t) => {
  const f = fixture(t);
  for (const arch of [Arch.arm64, Arch.x64]) {
    await config.afterPack({ ...f.context, arch, targets: [{ name: 'dir' }] });
    assert.deepEqual(validateMacUpdateConfig(f.app), { ...updateFeed, updaterCacheDirName: 'openopusclip-desktop-updater' });
    const event = { file: path.join(f.root, 'test.dmg'), target: { name: 'dmg' },
      packager: { platform: { name: 'mac' }, packagerOptions: { prepackaged: f.app } } };
    await config.artifactBuildCompleted(event);
    const settings = path.join(f.resources, 'app-update.yml');
    fs.writeFileSync(settings, 'provider: github\nowner: wrong\n');
    await assert.rejects(config.artifactBuildCompleted(event), /Invalid Mac update settings/);
    fs.unlinkSync(settings);
    await assert.rejects(config.artifactBuildCompleted(event), /Mac update settings/);
  }
});

test('local clone-release helper runs the normal afterPack hook after copying the runtime', async (t) => {
  const f = fixture(t);
  const source = path.join(f.root, 'source-stage');
  fs.renameSync(path.join(f.resources, 'stage'), source);
  const originalRealpath = fs.realpathSync;
  const childProcess = require('node:child_process');
  const realpath = mock.method(fs, 'realpathSync', (name, ...args) =>
    String(name).endsWith('/desktop-stage') ? source : originalRealpath(name, ...args));
  const copy = mock.method(childProcess, 'execFileSync', (_cmd, args) => fs.cpSync(args[1], args[2], { recursive: true }));
  try {
    const clone = require('../debug-updater/clone-release.config.cjs');
    await clone.afterPack(f.context);
    assert.equal(copy.mock.callCount(), 1);
    assert.equal(validateMacUpdateConfig(f.app).repo, 'openOpusClip');
  } finally {
    realpath.mock.restore();
    copy.mock.restore();
  }
});
