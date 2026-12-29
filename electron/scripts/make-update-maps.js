// Make the missing .blockmap of each Mac update ZIP of a release.
//
//   node scripts/make-update-maps.js <folder with latest-mac.yml and the ZIPs>
//
// The map tells the updater which parts of the ZIP a Mac already has. Without
// it every Mac downloads the whole ZIP. Prints the path of each map it made.
const fs = require('node:fs');
const path = require('node:path');
const yaml = require('js-yaml');
const { buildBlockMap } = require('app-builder-lib/out/targets/blockmap/blockmap');

async function makeUpdateMaps(folder) {
  const { files } = yaml.load(fs.readFileSync(path.join(folder, 'latest-mac.yml'), 'utf8'));
  const zips = files.filter((file) => file.url.endsWith('.zip'));
  if (!zips.length) throw new Error('latest-mac.yml lists no ZIP');
  const made = [];
  for (const { url, sha512 } of zips) {
    const zip = path.join(folder, path.basename(url));
    const map = `${zip}.blockmap`;
    if (fs.existsSync(map)) continue;
    const info = await buildBlockMap(zip, 'gzip', map);
    if (info.sha512 !== sha512) {
      fs.rmSync(map);
      throw new Error(`${path.basename(zip)} is not the file latest-mac.yml describes`);
    }
    made.push(map);
  }
  return made;
}

module.exports = makeUpdateMaps;

if (require.main === module) {
  makeUpdateMaps(process.argv[2]).then(
    (made) => made.forEach((map) => console.log(map)),
    (error) => {
      console.error(`make-update-maps: ${error.message}`);
      process.exit(1);
    }
  );
}
