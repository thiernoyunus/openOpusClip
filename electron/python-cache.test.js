// Run with: npm run test:python-cache
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { pythonCacheEnv, removeOldPythonCaches, clearPythonCache } = require('./python-cache');

const PYTHON = process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'python cache é '));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const resources = path.join(root, 'app');
  const userData = path.join(root, 'data');
  fs.mkdirSync(resources);
  fs.writeFileSync(path.join(resources, 'one.py'), 'VALUE = 1\n');
  const run = (extra = {}) => execFileSync(PYTHON, ['-c', 'import one; print(one.VALUE)'], {
    cwd: resources,
    encoding: 'utf8',
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1', ...pythonCacheEnv({ userData, version: '2.0.0', resources }), ...extra },
  }).trim();
  const saved = () => (fs.existsSync(userData) ? fs.readdirSync(userData, { recursive: true }) : [])
    .filter((name) => path.basename(name).startsWith('one.')).map((name) => path.join(userData, name));
  return { root, resources, userData, run, saved };
}

test('saves compiled files in the data folder and leaves the app untouched', (t) => {
  const f = fixture(t);
  assert.equal(f.run(), '1');
  assert.equal(f.saved().length, 1);
  assert.deepEqual(fs.readdirSync(f.resources), ['one.py']);
});

test('changed source is compiled again, not read from the old copy', (t) => {
  const f = fixture(t);
  f.run();
  fs.writeFileSync(path.join(f.resources, 'one.py'), 'VALUE = 22\n');
  assert.equal(f.run(), '22');
});

test('an empty saved file or an unusable folder does not stop Python', (t) => {
  const f = fixture(t);
  f.run();
  fs.writeFileSync(f.saved()[0], '');
  assert.equal(f.run(), '1');
  clearPythonCache(f);
  assert.deepEqual(f.saved(), []);
  fs.mkdirSync(f.userData, { recursive: true });
  fs.writeFileSync(path.join(f.userData, 'pycache'), 'a file, not a folder');
  assert.equal(f.run(), '1');
});

test('a Mac app run from a random temporary folder saves nothing', () => {
  assert.deepEqual(
    pythonCacheEnv({ userData: '/d', version: '1', resources: '/private/var/folders/x/AppTranslocation/ABC/d/openOpusClip.app/Contents/Resources/stage' }),
    { PYTHONDONTWRITEBYTECODE: '1' });
});

test('only other versions are removed', async (t) => {
  const f = fixture(t);
  await removeOldPythonCaches({ userData: f.userData, version: '2.0.0' }); // nothing there yet
  for (const v of ['1.0.0', '2.0.0']) fs.mkdirSync(path.join(f.userData, 'pycache', v, 'a'), { recursive: true });
  fs.writeFileSync(path.join(f.userData, 'keep.txt'), '');
  await removeOldPythonCaches({ userData: f.userData, version: '2.0.0' });
  assert.deepEqual(fs.readdirSync(path.join(f.userData, 'pycache')), ['2.0.0']);
  assert.ok(fs.existsSync(path.join(f.userData, 'keep.txt')));
});
