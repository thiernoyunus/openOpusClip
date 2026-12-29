// Package both Mac architectures at the same time, for `npm run package:both`.
//
// One electron-builder run handles arm64 and x64 strictly one after the other,
// and most of each half is spent waiting on Apple: a timestamp request per
// signed binary, then the notarization scan. Two runs side by side share that
// wait. Each writes to its own folder, because both produce a latest-mac.yml
// and the second would overwrite the first; the two are merged at the end into
// the single file (all four artifacts) the updater needs.
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

// x64 first: the order a single electron-builder run writes, so the legacy
// top-level `path`/`sha512` keep pointing at the same zip.
const ARCHES = ['x64', 'arm64'];
const ELECTRON_DIR = path.join(__dirname, '..');
const METADATA = 'latest-mac.yml';

// Side by side, both disk images and both upload zips are being written at
// once. Below this, fall back to one after the other.
const MIN_FREE_GB = 18;

function mergeMetadata(infos) {
  const versions = new Set(infos.map((info) => info.version));
  if (versions.size !== 1) throw new Error(`versions differ: ${[...versions].join(', ')}`);
  const byType = (ext) => infos.flatMap((info) => info.files.filter((f) => f.url.endsWith(ext)));
  const files = [...byType('.zip'), ...byType('.dmg')];
  for (const arch of ARCHES) {
    for (const ext of ['zip', 'dmg']) {
      if (files.filter((f) => f.url.endsWith(`-${arch}.${ext}`)).length !== 1) {
        throw new Error(`${METADATA} must list exactly one ${arch} ${ext}`);
      }
    }
  }
  return {
    ...infos[0],
    files,
    path: files[0].url,
    sha512: files[0].sha512,
    releaseDate: infos.map((info) => info.releaseDate).sort().at(-1),
  };
}

// Move both runs' results into dist/, where a single run would have left them.
function collect(dist) {
  const yaml = require('js-yaml');
  const outDirs = ARCHES.map((arch) => path.join(dist, arch));
  const merged = mergeMetadata(
    outDirs.map((dir) => yaml.load(fs.readFileSync(path.join(dir, METADATA), 'utf8')))
  );
  for (const dir of outDirs) {
    for (const name of fs.readdirSync(dir)) {
      if (name === METADATA || name.startsWith('builder-')) continue;
      const target = path.join(dist, name);
      fs.rmSync(target, { recursive: true, force: true });
      fs.renameSync(path.join(dir, name), target);
    }
    fs.rmSync(dir, { recursive: true });
  }
  fs.writeFileSync(path.join(dist, METADATA), yaml.dump(merged, { lineWidth: -1 }));
}

// Never publish from here: on a release tag each run would upload its own
// half of latest-mac.yml before the two are merged.
function build(args, label) {
  const child = spawn(
    process.execPath,
    [require.resolve('electron-builder/cli.js'), '--mac', 'dmg', 'zip', '--publish', 'never', ...args],
    { cwd: ELECTRON_DIR, stdio: ['ignore', 'pipe', 'pipe'] }
  );
  for (const [from, to] of [[child.stdout, process.stdout], [child.stderr, process.stderr]]) {
    require('node:readline').createInterface({ input: from })
      .on('line', (line) => to.write(`${label}${line}\n`));
  }
  const done = new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code, signal) =>
      code === 0 ? resolve() : reject(new Error(`${label || 'packaging '}failed (${signal || code})`)));
  });
  return { child, done };
}

async function main() {
  const dist = path.join(ELECTRON_DIR, 'dist');
  fs.mkdirSync(dist, { recursive: true });
  const disk = fs.statfsSync(dist);
  const freeGb = (disk.bavail * disk.bsize) / 1e9;
  // With a certificate file (CSC_LINK) electron-builder makes a temporary
  // keychain that two runs at once would delete from under each other.
  require('./load-env')();
  const reason = process.env.CSC_LINK ? 'CSC_LINK is set'
    : freeGb < MIN_FREE_GB ? `${freeGb.toFixed(0)} GB free (under ${MIN_FREE_GB})` : null;
  if (reason) {
    console.log(`  • ${reason}: packaging one Mac version at a time`);
    await build(['--arm64', '--x64'], '').done;
    return;
  }
  for (const arch of ARCHES) fs.rmSync(path.join(dist, arch), { recursive: true, force: true });
  const runs = ARCHES.map((arch) =>
    build([`--${arch}`, `-c.directories.output=dist/${arch}`], `[${arch}] `));
  try {
    await Promise.all(runs.map((run) => run.done));
  } catch (error) {
    for (const run of runs) run.child.kill();
    throw error;
  }
  collect(dist);
  console.log(`  • both Mac versions packaged, one ${METADATA} in dist/`);
}

module.exports = { collect, mergeMetadata };

if (require.main === module) {
  main().catch((error) => {
    console.error(`package-both: ${error.message}`);
    process.exit(1);
  });
}
