const { execFileSync } = require('node:child_process');
const path = require('node:path');
const checkMacUpdateZip = require('../../electron/scripts/check-mac-update-zip');
const { validateMacUpdateConfig } = require('../../electron/scripts/mac-update-config');

// A prepackaged app is already signed; the normal afterSign hook cannot run.
const verified = new Set();

module.exports = {
  appId: 'com.openopusclip.desktop',
  productName: 'openOpusClip',
  mac: {
    identity: null,
    notarize: false,
    artifactName: '${productName}-${version}-${arch}.${ext}',
    target: ['zip'],
  },
  publish: { provider: 'github', owner: 'thiernoyunus', repo: 'openOpusClip' },
  artifactBuildCompleted: async (event) => {
    if (event.packager?.platform?.name !== 'mac' || event.target?.name !== 'zip') return;
    const app = event.packager.packagerOptions?.prepackaged;
    if (!app || !path.isAbsolute(app) || path.basename(app) !== 'openOpusClip.app') {
      throw new Error('The ZIP must use a prepackaged openOpusClip.app');
    }
    if (typeof event.file !== 'string' || !/\.zip(?:\.blockmap)?$/.test(event.file)) {
      throw new Error('Unexpected ZIP artifact name');
    }
    validateMacUpdateConfig(app);
    execFileSync('xcrun', ['stapler', 'validate', app], { stdio: 'inherit' });
    await checkMacUpdateZip(event);
    verified.add(event.file.endsWith('.zip.blockmap') ? 'blockmap' : 'zip');
  },
  afterAllArtifactBuild: async () => {
    if (!verified.has('zip') || !verified.has('blockmap')) {
      throw new Error('The checked ZIP and its blockmap were not both produced');
    }
    return [];
  },
};
