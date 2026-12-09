const { execFileSync } = require('node:child_process');
const path = require('node:path');
const { validateMacUpdateConfig } = require('./scripts/mac-update-config');

// The normal config reads signing credentials and relies on afterSign, which
// does not run for a prepackaged app. Keep this configuration independent.
let verifiedApp = false;

module.exports = {
  appId: 'com.openopusclip.desktop',
  productName: 'openOpusClip',
  mac: {
    identity: null,
    notarize: false,
    artifactName: '${productName}-${version}-${arch}.${ext}',
    target: ['dmg'],
  },
  dmg: {
    sign: false,
    writeUpdateInfo: true,
    title: 'openOpusClip ${version}',
    icon: 'build/icon.icns',
    window: { width: 540, height: 400 },
    contents: [
      { x: 130, y: 220 },
      { x: 410, y: 220, type: 'link', path: '/Applications' },
    ],
  },
  publish: { provider: 'github', owner: 'thiernoyunus', repo: 'openOpusClip' },

  // Unlike afterSign, this runs for the actual prepackaged app. A failed or
  // missing check stops the build even if a local skip variable is set.
  artifactBuildCompleted: async (event) => {
    if (event.target?.name !== 'dmg' || !event.file?.endsWith('.dmg')) return;
    const app = event.packager?.packagerOptions?.prepackaged;
    if (!app || !path.isAbsolute(app) || path.basename(app) !== 'openOpusClip.app') {
      throw new Error('The DMG must use a prepackaged openOpusClip.app');
    }
    validateMacUpdateConfig(app);
    execFileSync('xcrun', ['stapler', 'validate', app], { stdio: 'inherit' });
    verifiedApp = true;
  },
  afterAllArtifactBuild: async () => {
    if (!verifiedApp) throw new Error('No prepackaged Mac app passed the notarization check');
    return [];
  },
};
