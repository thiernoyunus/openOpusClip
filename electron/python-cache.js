// Where the packaged app keeps Python's compiled files.
//
// Python compiles every module it loads and normally saves the result next to
// the source. The installed app must stay byte-for-byte unchanged (macOS checks
// its signature), so the results go in the user's data folder instead, one
// folder per app version. Without this, every start and every job compiles
// thousands of files again.
const fs = require('node:fs');
const path = require('node:path');

const cacheRoot = (userData) => path.join(userData, 'pycache');

function pythonCacheEnv({ userData, version, resources }) {
  // macOS runs an app that was never moved out of Downloads from a new random
  // folder each time. A cache could never be reused there, only pile up.
  if (resources.includes('/AppTranslocation/')) return { PYTHONDONTWRITEBYTECODE: '1' };
  // Python reads and writes only here when this is set, and silently skips
  // saving if the folder can't be written.
  return {
    PYTHONPYCACHEPREFIX: path.join(cacheRoot(userData), version),
    PYTHONDONTWRITEBYTECODE: '', // empty = off, even if set on the user's machine
  };
}

// Drop what other versions left behind. In the background: never delays a start.
async function removeOldPythonCaches({ userData, version }) {
  const root = cacheRoot(userData);
  const names = await fs.promises.readdir(root).catch(() => []);
  await Promise.all(names.filter((name) => name !== version).map((name) =>
    fs.promises.rm(path.join(root, name), { recursive: true, force: true }).catch(() => {})));
}

// After a crash, start clean next time in case a saved file was damaged.
function clearPythonCache({ userData }) {
  try {
    fs.rmSync(cacheRoot(userData), { recursive: true, force: true });
  } catch (err) {
    console.warn('Could not clear the Python cache: ' + err.message);
  }
}

module.exports = { pythonCacheEnv, removeOldPythonCaches, clearPythonCache };
