// Local release helper: APFS clones save disk space while preserving an
// independent copy that can be signed without changing the original stage.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const config = require('../electron/electron-builder.js');
const { Arch } = require('../electron/node_modules/builder-util');

module.exports = {
  ...config,
  beforePack: async (context) => {
    await config.beforePack(context);
    if (context.electronPlatformName === 'darwin') {
      context.packager.config.extraResources = [];
    }
  },
  afterPack: async (context) => {
    if (context.electronPlatformName === 'darwin') {
      const sourceName = Arch[context.arch] === 'x64' ? 'desktop-stage-x64' : 'desktop-stage';
      const source = fs.realpathSync(path.join(__dirname, '..', sourceName));
      const resources = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`, 'Contents', 'Resources');
      const destination = path.join(resources, 'stage');
      if (fs.existsSync(destination)) throw new Error(`Stage already exists: ${destination}`);
      console.log(`  • cloning verified runtime  source=${source} destination=${destination}`);
      execFileSync('/bin/cp', ['-cRp', source, destination], { stdio: 'inherit' });
    }
    if (config.afterPack) await config.afterPack(context);
  },
};
