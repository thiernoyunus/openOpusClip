// Reduce the copied Mac app before it is signed, without changing desktop-stage.
// Only ordinary CPython caches with a real source file can be rebuilt on import.
const fs = require('node:fs');
const path = require('node:path');

function requireDirectory(directory) {
  const info = fs.lstatSync(directory);
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw new Error(`Expected an ordinary directory in the new app: ${directory}`);
  }
}

function isRealFile(filename) {
  try {
    const info = fs.lstatSync(filename);
    return info.isFile() && !info.isSymbolicLink();
  } catch (err) {
    if (err.code === 'ENOENT') return false;
    throw err;
  }
}

module.exports = async function prunePythonBytecode(context) {
  if (context.electronPlatformName !== 'darwin') return;

  const name = context.packager.appInfo.productFilename;
  if (!name || name === '.' || name === '..' || path.basename(name) !== name) {
    throw new Error('Invalid app name in the packaging context');
  }

  const app = path.join(context.appOutDir, `${name}.app`);
  const contents = path.join(app, 'Contents');
  const resources = path.join(contents, 'Resources');
  const stage = path.join(resources, 'stage');
  const python = path.join(stage, 'python');
  for (const directory of [app, contents, resources, stage, python]) {
    requireDirectory(directory);
  }

  // A link anywhere in the app may point at a cache file. Remember its target
  // before removing anything, and never walk through a linked directory.
  const linkTargets = new Set();
  const candidates = [];
  const pending = [app];
  while (pending.length) {
    const directory = pending.pop();
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const filename = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) {
        try {
          linkTargets.add(fs.realpathSync(filename));
        } catch (err) {
          // A dangling or circular link cannot point at a file we will remove.
          if (err.code !== 'ENOENT' && err.code !== 'ELOOP') throw err;
        }
      } else if (entry.isDirectory()) {
        pending.push(filename);
      } else if (
        entry.isFile() &&
        directory.startsWith(`${python}${path.sep}`) &&
        path.basename(directory) === '__pycache__'
      ) {
        const match = entry.name.match(/^(.+)\.cpython-\d+(?:\.opt-[12])?\.pyc$/);
        if (!match) continue;
        const source = path.join(path.dirname(directory), `${match[1]}.py`);
        if (isRealFile(source)) candidates.push({ filename, source });
      }
    }
  }

  // All directories beneath python were reached without following links, so
  // this gives the real path of each candidate without resolving 20,000 files.
  const realPython = path.join(fs.realpathSync(app), 'Contents', 'Resources', 'stage', 'python');
  let files = 0;
  let bytes = 0;
  for (const candidate of candidates) {
    const realFile = path.join(realPython, path.relative(python, candidate.filename));
    if (linkTargets.has(realFile) || !isRealFile(candidate.source)) continue;
    const info = fs.lstatSync(candidate.filename);
    if (!info.isFile() || info.isSymbolicLink()) continue;
    fs.unlinkSync(candidate.filename);
    files += 1;
    bytes += info.size;
  }
  console.log(`  • trimmed Python caches  files=${files} size=${(bytes / 1024 / 1024).toFixed(1)} MiB`);
  return { files, bytes };
};
