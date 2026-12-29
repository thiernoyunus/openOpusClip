// Run with: node --test electron/small-updates.test.js
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { gunzipSync } = require('node:zlib');
const { computeOperations, OperationKind } = require('electron-updater/out/differentialDownloader/downloadPlanBuilder');
const makeUpdateMaps = require('./scripts/make-update-maps');
const stablePythonDates = require('./scripts/stable-python-dates');

function tempFolder(t) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'small-updates-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  return folder;
}

test('a Python file gets a new date only when its content changes', (t) => {
  const app = tempFolder(t);
  const python = path.join(app, 'Contents', 'Resources', 'stage', 'python', 'lib');
  fs.mkdirSync(python, { recursive: true });
  const file = path.join(python, 'a.py');
  const outside = path.join(app, 'Contents', 'Resources', 'stage', 'index.html');
  fs.writeFileSync(file, 'x = 1');
  fs.writeFileSync(outside, 'page');
  fs.utimesSync(outside, 1e9, 1e9);
  fs.symlinkSync(outside, path.join(python, 'link.html'));

  const date = () => { stablePythonDates(app); return fs.statSync(file).mtimeMs; };
  const first = date();
  fs.writeFileSync(file, 'x = 1'); // copied again for the next release
  assert.equal(date(), first);
  assert.equal(fs.statSync(file).atimeMs, first);
  assert.equal(first % 2000, 0);
  fs.writeFileSync(file, 'x = 2'); // same size, other content
  assert.notEqual(date(), first);
  assert.equal(fs.statSync(outside).mtimeMs, 1e12); // never touched through the link
});

test('a missing map is made, and the updater then downloads only what changed', async (t) => {
  const release = (content) => {
    const folder = tempFolder(t);
    fs.writeFileSync(path.join(folder, 'app-arm64.zip'), content);
    const sha512 = crypto.createHash('sha512').update(content).digest('base64');
    fs.writeFileSync(path.join(folder, 'latest-mac.yml'),
      `files:\n  - url: app-arm64.zip\n    sha512: ${sha512}\n  - url: app-arm64.dmg\n    sha512: other\n`);
    return folder;
  };
  const before = crypto.randomBytes(3e6);
  const after = Buffer.concat([before.subarray(0, 1e6), crypto.randomBytes(5e4), before.subarray(1e6)]);
  const maps = [];
  for (const content of [before, after]) {
    const made = await makeUpdateMaps(release(content));
    assert.equal(made.length, 1);
    maps.push(JSON.parse(gunzipSync(fs.readFileSync(made[0]))));
  }
  const operations = computeOperations(maps[0], maps[1], { info() {}, warn() {}, debug: null });
  const size = operations.filter((o) => o.kind === OperationKind.DOWNLOAD).reduce((sum, o) => sum + o.end - o.start, 0);
  assert.ok(size >= 5e4 && size < 3e5, `${size} bytes`);
});

test('an existing map is kept, and a ZIP that does not match gets none', async (t) => {
  const folder = tempFolder(t);
  const zip = path.join(folder, 'app-x64.zip');
  fs.writeFileSync(zip, 'zip');
  fs.writeFileSync(path.join(folder, 'latest-mac.yml'), 'files:\n  - url: app-x64.zip\n    sha512: wrong\n');
  await assert.rejects(makeUpdateMaps(folder), /not the file/);
  assert.equal(fs.existsSync(`${zip}.blockmap`), false);
  fs.writeFileSync(`${zip}.blockmap`, 'kept');
  assert.deepEqual(await makeUpdateMaps(folder), []);
  assert.equal(fs.readFileSync(`${zip}.blockmap`, 'utf8'), 'kept');
});
