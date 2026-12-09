// Settings that must be inside the app before it is signed.
const fs = require('node:fs');
const path = require('node:path');
const yaml = require('js-yaml');

const updateFeed = Object.freeze({
  provider: 'github',
  owner: 'thiernoyunus',
  repo: 'openOpusClip',
});
const cacheName = 'openopusclip-desktop-updater';

function validateMacUpdateConfig(appPath) {
  const file = path.join(appPath, 'Contents', 'Resources', 'app-update.yml');
  let config;
  try {
    config = yaml.load(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error(`Cannot read valid Mac update settings in ${file}: ${error.message}`);
  }
  if (!config || typeof config !== 'object' || Array.isArray(config) ||
      Object.entries(updateFeed).some(([key, value]) => config[key] !== value) ||
      config.updaterCacheDirName !== cacheName) {
    throw new Error(`Invalid Mac update settings in ${file}; rebuild the app before signing it`);
  }
  return config;
}

function writeMacUpdateConfig(context) {
  const appInfo = context.packager.appInfo;
  if (appInfo.updaterCacheDirName !== cacheName) {
    throw new Error(`Unexpected Mac update folder name: ${appInfo.updaterCacheDirName}`);
  }
  const appPath = path.join(context.appOutDir, `${appInfo.productFilename}.app`);
  const file = path.join(appPath, 'Contents', 'Resources', 'app-update.yml');
  fs.writeFileSync(file, yaml.dump({ ...updateFeed, updaterCacheDirName: cacheName }));
  validateMacUpdateConfig(appPath);
}

module.exports = { updateFeed, validateMacUpdateConfig, writeMacUpdateConfig };
