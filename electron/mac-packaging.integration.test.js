// Builds a small disposable app with the real dir -> --prepackaged ZIP path.
// Run on macOS with dependencies installed: node --test electron/mac-packaging.integration.test.js
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { build, Platform } = require('electron-builder');
const { Arch } = require('builder-util');
const config = require('./electron-builder');
const { validateMacUpdateConfig } = require('./scripts/mac-update-config');

test('real Mac dir build retains update settings when packaged as a ZIP',
  { skip: process.platform !== 'darwin', timeout: 120000 }, async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openopusclip-dir-zip-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const project = path.join(root, 'project');
    const stage = path.join(root, 'stage');
    const output = path.join(root, 'dist');
    fs.mkdirSync(project);
    fs.mkdirSync(path.join(stage, 'python'), { recursive: true });
    fs.writeFileSync(path.join(stage, 'python', 'fixture.txt'), 'test runtime');
    fs.writeFileSync(path.join(project, 'main.js'), '// disposable test app\n');
    fs.writeFileSync(path.join(project, 'package.json'), JSON.stringify({
      name: 'openopusclip-desktop', version: '1.0.25', main: 'main.js', description: 'Test app', author: 'Test',
    }));
    const mac = { ...config.mac, identity: null, notarize: false };
    delete mac.entitlements;
    delete mac.entitlementsInherit;
    const testConfig = () => ({
      ...config, mac: structuredClone(mac), files: ['main.js', 'package.json'], npmRebuild: false,
      extraResources: [{ from: stage, to: 'stage' }],
      directories: { output },
      electronVersion: require('electron/package.json').version,
      electronDist: path.join(path.dirname(require.resolve('electron/package.json')), 'dist'),
      beforePack: async (context) => {
        await config.beforePack(context);
        context.packager.config.extraResources = [{ from: stage, to: 'stage' }];
      },
      afterSign: async (context) => validateMacUpdateConfig(path.join(context.appOutDir, 'openOpusClip.app')),
      afterAllArtifactBuild: async () => [],
    });
    const arch = process.arch === 'arm64' ? Arch.arm64 : Arch.x64;
    await build({ projectDir: project, config: testConfig(), targets: Platform.MAC.createTarget('dir', arch), publish: 'never' });
    const app = path.join(output, process.arch === 'arm64' ? 'mac-arm64' : 'mac', 'openOpusClip.app');
    assert.equal(validateMacUpdateConfig(app).repo, 'openOpusClip');

    const zipOptions = () => ({ projectDir: project, config: testConfig(), targets: Platform.MAC.createTarget('zip', arch), prepackaged: app, publish: 'never' });
    const artifacts = await build(zipOptions());
    assert.ok(artifacts.some((file) => file.endsWith('.zip')));
    assert.equal(validateMacUpdateConfig(app).repo, 'openOpusClip');
    fs.unlinkSync(path.join(app, 'Contents', 'Resources', 'app-update.yml'));
    await assert.rejects(build(zipOptions()), /Mac update settings/);
  });
